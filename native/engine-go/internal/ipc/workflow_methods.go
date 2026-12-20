// 工作流任务 IPC 方法：校验/批准定义、启动任务、查询详情、人工处理与取消。
package ipc

import (
	"context"
	"errors"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workflows"
)

func mapWorkflowErr(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, workflows.ErrWorkflowNotFound), errors.Is(err, workflows.ErrTaskNotFound), errors.Is(err, workflows.ErrRoundNotFound):
		return &task.Error{Code: "not_found", Message: err.Error()}
	case errors.Is(err, workflows.ErrWorkflowNotApproved):
		return &task.Error{Code: "not_approved", Message: err.Error()}
	case errors.Is(err, workflows.ErrInvalidDefinition), errors.Is(err, workflows.ErrInvalidName),
		errors.Is(err, workflows.ErrUnknownOutcome), errors.Is(err, workflows.ErrDocumentRequired),
		errors.Is(err, workflows.ErrSendBackLimit), errors.Is(err, workflows.ErrRoundNotActive),
		errors.Is(err, workflows.ErrSessionMismatch), errors.Is(err, workflows.ErrTaskClosed),
		errors.Is(err, workflows.ErrTaskStateInvalid):
		return &task.Error{Code: "invalid_params", Message: err.Error()}
	default:
		return &task.Error{Code: "internal_error", Message: err.Error()}
	}
}

type workflowTaskDetail struct {
	Task       workflows.Task        `json:"task"`
	Definition *workflows.Definition `json:"definition"`
	State      *workflows.TaskState  `json:"state"`
}

// dispatchWorkflowV2 处理工作流相关方法；未匹配时返回 handled=false 交给后续分发。
func (s *Server) dispatchWorkflowV2(req request) (any, bool, error) {
	switch req.Method {
	case "workflows.plan":
		p, err := params[struct {
			Description   string `json:"description"`
			ModelID       string `json:"modelId"`
			AllowParallel bool   `json:"allowParallel"`
			AutoReview    bool   `json:"autoReview"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.config == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流自动规划。"}
		}
		modelID := strings.TrimSpace(p.ModelID)
		if modelID == "" {
			if list := s.config.NativeModels(); len(list) > 0 {
				modelID = list[0].ID
			}
		}
		client, selected, clientErr := s.config.ModelClient(modelID)
		if clientErr != nil {
			return nil, true, clientErr
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		result, planErr := workflows.Plan(ctx, func(ctx context.Context, messages []model.Message) (string, error) {
			text, _, streamErr := client.Stream(ctx, selected.ID, "", messages, nil, nil, nil)
			return text, streamErr
		}, workflows.PlanOptions{
			Description:   p.Description,
			AllowParallel: p.AllowParallel,
			AutoReview:    p.AutoReview,
		})
		if planErr != nil {
			if errors.Is(planErr, workflows.ErrPlanEmpty) || errors.Is(planErr, workflows.ErrInvalidDefinition) {
				return nil, true, &task.Error{Code: "invalid_params", Message: planErr.Error()}
			}
			return nil, true, &task.Error{Code: "internal_error", Message: planErr.Error()}
		}
		return result, true, nil

	case "workflows.validate":
		p, err := params[struct {
			YAML string `json:"yaml"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		def, parseErr := workflows.ParseDefinition(p.YAML)
		if parseErr != nil {
			return nil, true, mapWorkflowErr(parseErr)
		}
		return map[string]any{"valid": true, "definition": def}, true, nil

	case "workflows.approve":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.Workflows == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化工作流。"}
		}
		wf, approveErr := s.stores.Workflows.Approve(p.ID)
		return wf, true, mapWorkflowErr(approveErr)

	case "workflows.tasks.start":
		p, err := params[struct {
			WorkflowID     string  `json:"workflowId"`
			ProjectPath    string  `json:"projectPath"`
			Title          string  `json:"title"`
			Text           string  `json:"text"`
			PinsJSON       string  `json:"pinsJson"`
			PermissionJSON string  `json:"permissionJson"`
			WorktreeJSON   *string `json:"worktreeJson"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.WorkflowSvc == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流任务。"}
		}
		item, startErr := s.stores.WorkflowSvc.StartTask(context.Background(), p.WorkflowID, workflows.StartOptions{
			ProjectPath:    p.ProjectPath,
			Title:          p.Title,
			Text:           p.Text,
			PinsJSON:       p.PinsJSON,
			PermissionJSON: p.PermissionJSON,
			WorktreeJSON:   p.WorktreeJSON,
		})
		return item, true, mapWorkflowErr(startErr)

	case "workflows.tasks.get":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.Workflows == nil {
			return nil, true, &task.Error{Code: "not_found", Message: "未找到指定工作流任务"}
		}
		item, getErr := s.stores.Workflows.GetTask(p.ID)
		if getErr != nil {
			return nil, true, mapWorkflowErr(getErr)
		}
		def, defErr := workflows.ParseDefinitionJSON(item.WorkflowSnapshotJSON)
		if defErr != nil {
			return nil, true, mapWorkflowErr(defErr)
		}
		state, stateErr := workflows.ParseTaskState(item)
		if stateErr != nil {
			return nil, true, mapWorkflowErr(stateErr)
		}
		return workflowTaskDetail{Task: item, Definition: def, State: state}, true, nil

	case "workflows.tasks.respond":
		p, err := params[struct {
			TaskID  string `json:"taskId"`
			RoundID string `json:"roundId"`
			Outcome string `json:"outcome"`
			Note    string `json:"note"`
			Comment string `json:"comment"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.WorkflowSvc == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流任务。"}
		}
		item, respErr := s.stores.WorkflowSvc.ResolveGate(context.Background(), p.TaskID, workflows.GateInput{
			RoundID: p.RoundID,
			Outcome: p.Outcome,
			Note:    p.Note,
			Comment: p.Comment,
		})
		return item, true, mapWorkflowErr(respErr)

	case "workflows.tasks.report":
		p, err := params[struct {
			TaskID       string   `json:"taskId"`
			RoundID      string   `json:"roundId"`
			SessionID    string   `json:"sessionId"`
			Outcome      string   `json:"outcome"`
			Note         string   `json:"note"`
			DocumentRef  string   `json:"documentRef"`
			Deliverables []string `json:"deliverables"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.WorkflowSvc == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流任务。"}
		}
		item, repErr := s.stores.WorkflowSvc.ReportStep(context.Background(), p.TaskID, workflows.ReportInput{
			RoundID:      p.RoundID,
			SessionID:    p.SessionID,
			Outcome:      p.Outcome,
			Note:         p.Note,
			DocumentRef:  p.DocumentRef,
			Deliverables: p.Deliverables,
		})
		return item, true, mapWorkflowErr(repErr)

	case "workflows.tasks.resume":
		p, err := params[struct {
			TaskID        string `json:"taskId"`
			ExtendRounds  int    `json:"extendRounds"`
			ExtendMinutes int    `json:"extendMinutes"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.WorkflowSvc == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流任务。"}
		}
		extendRounds, extendMinutes := p.ExtendRounds, p.ExtendMinutes
		if extendRounds <= 0 {
			extendRounds = 20
		}
		if extendMinutes <= 0 {
			extendMinutes = 60
		}
		item, resumeErr := s.stores.WorkflowSvc.ResumeTask(context.Background(), p.TaskID, extendRounds, extendMinutes)
		return item, true, mapWorkflowErr(resumeErr)

	case "workflows.tasks.cancel":
		p, err := params[struct {
			TaskID string `json:"taskId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.WorkflowSvc == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持工作流任务。"}
		}
		item, cancelErr := s.stores.WorkflowSvc.CancelTask(context.Background(), p.TaskID)
		return item, true, mapWorkflowErr(cancelErr)
	}
	return nil, false, nil
}

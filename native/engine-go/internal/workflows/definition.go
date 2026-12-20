// 工作流定义：YAML 解析、默认值规整与静态校验（纯函数，不触碰数据库与文件）。
package workflows

import (
	"bytes"
	"errors"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"
)

// 默认限额与硬上限，避免用户写错数字导致任务无限循环。
const (
	DefaultSendBack    = 3
	MaxSendBack        = 20
	DefaultMaxRounds   = 500
	MaxMaxRounds       = 5000
	DefaultMaxMinutes  = 7 * 24 * 60
	MaxMaxMinutes      = 30 * 24 * 60
	DefaultMaxParallel = 3
	MaxMaxParallel     = 9
	EndTarget          = "end"
	ModeAuto           = "auto"
	ModeInput          = "input"
	ModeCollab         = "collab"
	ModeReview         = "review"
	HandInNote         = "note"
	HandInOutcome      = "outcome"
	HandInDocument     = "document"
	// 权限模式与 Kettu 对齐：只读、工作区访问、自动审查、完全访问。
	PermissionRead       = "read"
	PermissionWorkspace  = "workspace"
	PermissionAutoReview = "auto_review"
	PermissionFull       = "full"
)

// Targets 表示 outcome 的去向，支持 YAML 单值（字符串）或列表（并行分支）。
type Targets []string

// UnmarshalYAML 兼容 `to: next` 与 `to: [a, b]` 两种写法。
func (t *Targets) UnmarshalYAML(node *yaml.Node) error {
	switch node.Kind {
	case yaml.ScalarNode:
		var s string
		if err := node.Decode(&s); err != nil {
			return err
		}
		s = strings.TrimSpace(s)
		if s == "" {
			return errors.New("outcome 的 to 不能为空")
		}
		*t = Targets{s}
		return nil
	case yaml.SequenceNode:
		var list []string
		if err := node.Decode(&list); err != nil {
			return err
		}
		out := make(Targets, 0, len(list))
		for _, item := range list {
			item = strings.TrimSpace(item)
			if item == "" {
				return errors.New("outcome 的 to 列表不能包含空值")
			}
			out = append(out, item)
		}
		if len(out) == 0 {
			return errors.New("outcome 的 to 不能为空列表")
		}
		*t = out
		return nil
	default:
		return errors.New("outcome 的 to 只能是步骤 id 或步骤 id 列表")
	}
}

// Limits 描述工作流级熔断与并发限制。
type Limits struct {
	SendBack           int `yaml:"sendBack,omitempty" json:"sendBack"`
	MaxRounds          int `yaml:"maxRounds,omitempty" json:"maxRounds"`
	MaxDurationMinutes int `yaml:"maxDurationMinutes,omitempty" json:"maxDurationMinutes"`
	MaxParallel        int `yaml:"maxParallel,omitempty" json:"maxParallel"`
}

// StepInput 描述人工输入步骤的占位提示、附件能力、必填与可选答案。
type StepInput struct {
	Placeholder      string   `yaml:"placeholder,omitempty" json:"placeholder,omitempty"`
	AllowAttachments bool     `yaml:"allow_attachments,omitempty" json:"allowAttachments,omitempty"`
	Required         bool     `yaml:"required,omitempty" json:"required,omitempty"`
	Choices          []string `yaml:"choices,omitempty" json:"choices,omitempty"`
}

// Branch 是 Kettu format 2 中 step.branches 的单项，规整后转换成 Outcome。
type Branch struct {
	Label string `yaml:"label" json:"label"`
	To    string `yaml:"to,omitempty" json:"to,omitempty"`
	End   string `yaml:"end,omitempty" json:"end,omitempty"`
	Limit int    `yaml:"limit,omitempty" json:"limit,omitempty"`
}

// StepOptions 是 Kettu format 2 中 step.options 的嵌套写法；与扁平字段等价，扁平字段优先。
type StepOptions struct {
	ReviewOf   string   `yaml:"review_of,omitempty" json:"reviewOf,omitempty"`
	Tools      []string `yaml:"tools,omitempty" json:"tools,omitempty"`
	Host       string   `yaml:"host,omitempty" json:"host,omitempty"`
	Project    string   `yaml:"project,omitempty" json:"project,omitempty"`
	Role       string   `yaml:"role,omitempty" json:"role,omitempty"`
	ModelHint  string   `yaml:"model_hint,omitempty" json:"modelHint,omitempty"`
	Permission string   `yaml:"permission,omitempty" json:"permission,omitempty"`
	Agent      string   `yaml:"agent,omitempty" json:"agent,omitempty"`
	Model      string   `yaml:"model,omitempty" json:"model,omitempty"`
	Effort     string   `yaml:"effort,omitempty" json:"effort,omitempty"`
}

// Outcome 描述某步骤结束时的一种结果及其去向。
type Outcome struct {
	Name  string  `yaml:"name" json:"name"`
	To    Targets `yaml:"to" json:"to"`
	Limit int     `yaml:"limit,omitempty" json:"limit,omitempty"`
}

// Step 描述工作流中的一个步骤；步骤之间只通过 outcome 与交付物传递信息。
type Step struct {
	ID       string    `yaml:"id" json:"id"`
	Name     string    `yaml:"name,omitempty" json:"name,omitempty"`
	Mode     string    `yaml:"mode,omitempty" json:"mode,omitempty"`
	HandIn   string    `yaml:"handIn,omitempty" json:"handIn,omitempty"`
	Prompt   string    `yaml:"prompt,omitempty" json:"prompt,omitempty"`
	Role     string    `yaml:"role,omitempty" json:"role,omitempty"`
	Hint     string    `yaml:"hint,omitempty" json:"hint,omitempty"`
	ReviewOf string    `yaml:"reviewOf,omitempty" json:"reviewOf,omitempty"`
	Outcomes []Outcome `yaml:"outcomes,omitempty" json:"outcomes"`

	// Kettu format 2 扩展字段；旧 outcomes 写法与这些字段可以混用。
	Input      *StepInput   `yaml:"input,omitempty" json:"input,omitempty"`
	Output     string       `yaml:"output,omitempty" json:"output,omitempty"`
	Next       Targets      `yaml:"next,omitempty" json:"next,omitempty"`
	Branches   []Branch     `yaml:"branches,omitempty" json:"branches,omitempty"`
	Options    *StepOptions `yaml:"options,omitempty" json:"options,omitempty"`
	Tools      []string     `yaml:"tools,omitempty" json:"tools,omitempty"`
	ModelHint  string       `yaml:"model_hint,omitempty" json:"modelHint,omitempty"`
	Host       string       `yaml:"host,omitempty" json:"host,omitempty"`
	Project    string       `yaml:"project,omitempty" json:"project,omitempty"`
	Permission string       `yaml:"permission,omitempty" json:"permission,omitempty"`
	Agent      string       `yaml:"agent,omitempty" json:"agent,omitempty"`
	Model      string       `yaml:"model,omitempty" json:"model,omitempty"`
	Effort     string       `yaml:"effort,omitempty" json:"effort,omitempty"`
}

// Definition 是一份完整的工作流定义；运行中的任务会保存它的快照。
type Definition struct {
	Format      int    `yaml:"format,omitempty" json:"format,omitempty"`
	Name        string `yaml:"name" json:"name"`
	ShortName   string `yaml:"short_name,omitempty" json:"shortName,omitempty"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
	When        string `yaml:"when,omitempty" json:"when,omitempty"`
	Limits      Limits `yaml:"limits,omitempty" json:"limits"`
	Steps       []Step `yaml:"steps" json:"steps"`
}

var (
	// ErrInvalidDefinition 表示工作流定义未通过静态校验。
	ErrInvalidDefinition = errors.New("工作流定义不合法")
)

func invalidf(format string, args ...any) error {
	return fmt.Errorf("%w：%s", ErrInvalidDefinition, fmt.Sprintf(format, args...))
}

// ParseDefinition 解析并规整一份工作流 YAML；未知字段会报错，避免拼写错误被静默忽略。
func ParseDefinition(raw string) (Definition, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return Definition{}, invalidf("定义为空")
	}
	var def Definition
	dec := yaml.NewDecoder(bytes.NewBufferString(raw))
	dec.KnownFields(true)
	if err := dec.Decode(&def); err != nil {
		return Definition{}, invalidf("YAML 解析失败：%v", err)
	}
	if err := NormalizeDefinition(&def); err != nil {
		return Definition{}, err
	}
	return def, nil
}

// NormalizeDefinition 补齐默认值并执行静态校验；返回的 Definition 可直接作为任务快照。
func NormalizeDefinition(def *Definition) error {
	if def == nil {
		return invalidf("定义为空")
	}
	def.Name = strings.TrimSpace(def.Name)
	if def.Name == "" {
		return invalidf("缺少 name")
	}
	lim := &def.Limits
	if lim.SendBack == 0 {
		lim.SendBack = DefaultSendBack
	}
	if lim.SendBack < 0 || lim.SendBack > MaxSendBack {
		return invalidf("limits.sendBack 必须在 0–%d 之间，当前为 %d", MaxSendBack, lim.SendBack)
	}
	if lim.MaxRounds == 0 {
		lim.MaxRounds = DefaultMaxRounds
	}
	if lim.MaxRounds < 0 || lim.MaxRounds > MaxMaxRounds {
		return invalidf("limits.maxRounds 必须在 1–%d 之间，当前为 %d", MaxMaxRounds, lim.MaxRounds)
	}
	if lim.MaxDurationMinutes == 0 {
		lim.MaxDurationMinutes = DefaultMaxMinutes
	}
	if lim.MaxDurationMinutes < 0 || lim.MaxDurationMinutes > MaxMaxMinutes {
		return invalidf("limits.maxDurationMinutes 必须在 1–%d 之间，当前为 %d", MaxMaxMinutes, lim.MaxDurationMinutes)
	}
	if lim.MaxParallel == 0 {
		lim.MaxParallel = DefaultMaxParallel
	}
	if lim.MaxParallel < 0 || lim.MaxParallel > MaxMaxParallel {
		return invalidf("limits.maxParallel 必须在 1–%d 之间，当前为 %d", MaxMaxParallel, lim.MaxParallel)
	}

	if len(def.Steps) == 0 {
		return invalidf("steps 不能为空")
	}
	seen := map[string]int{}
	for i := range def.Steps {
		st := &def.Steps[i]
		st.ID = strings.TrimSpace(st.ID)
		st.Name = strings.TrimSpace(st.Name)
		if st.ID == "" {
			return invalidf("第 %d 个步骤缺少 id", i+1)
		}
		if st.ID == EndTarget {
			return invalidf("步骤 id 不能使用保留字 %q", EndTarget)
		}
		if prev, dup := seen[st.ID]; dup {
			return invalidf("步骤 id %q 重复（第 %d 与第 %d 个）", st.ID, prev+1, i+1)
		}
		seen[st.ID] = i

		st.Mode = strings.TrimSpace(st.Mode)
		if st.Mode == "" {
			st.Mode = ModeAuto
		}
		switch st.Mode {
		case ModeAuto, ModeInput, ModeCollab, ModeReview:
		default:
			return invalidf("步骤 %q 的 mode %q 不受支持（可选 auto / input / collab / review）", st.ID, st.Mode)
		}
		// Kettu format 2：先合并 options 嵌套字段，再把 branches/next 与 output 规整为现有结构。
		applyStepOptions(st)
		normalizeStepInput(st)
		if len(st.Outcomes) == 0 {
			if len(st.Branches) > 0 {
				for _, br := range st.Branches {
					name := strings.TrimSpace(br.Label)
					target := strings.TrimSpace(br.To)
					if strings.TrimSpace(br.End) != "" {
						target = EndTarget
					}
					if name == "" || target == "" {
						return invalidf("步骤 %q 的 branches 每项都需要 label 与 to/end", st.ID)
					}
					limit := br.Limit
					if limit < 0 {
						return invalidf("步骤 %q 的分支 %q limit 不能为负数", st.ID, name)
					}
					st.Outcomes = append(st.Outcomes, Outcome{Name: name, To: Targets{target}, Limit: limit})
				}
			} else if len(st.Next) > 0 {
				st.Outcomes = []Outcome{{Name: "完成", To: append(Targets(nil), st.Next...)}}
			}
		}
		if strings.EqualFold(strings.TrimSpace(st.Output), "document") {
			if strings.TrimSpace(st.HandIn) == "" {
				st.HandIn = HandInDocument
			}
		}
		if st.Permission != "" {
			if err := validatePermissionMode(st.Permission); err != nil {
				return invalidf("步骤 %q：%v", st.ID, err)
			}
		}
		st.HandIn = strings.TrimSpace(st.HandIn)
		if st.HandIn == "" {
			st.HandIn = HandInNote
		}
		switch st.HandIn {
		case HandInNote, HandInOutcome, HandInDocument:
		default:
			return invalidf("步骤 %q 的 handIn %q 不受支持（可选 note / outcome / document）", st.ID, st.HandIn)
		}
		if st.Name == "" {
			st.Name = st.ID
		}
	}

	// 第二遍校验交叉引用，保证此时 seen 已完整。
	for i := range def.Steps {
		st := &def.Steps[i]
		if st.ReviewOf != "" {
			if _, ok := seen[st.ReviewOf]; !ok {
				return invalidf("步骤 %q 的 reviewOf 指向不存在的步骤 %q", st.ID, st.ReviewOf)
			}
			if st.ReviewOf == st.ID {
				return invalidf("步骤 %q 的 reviewOf 不能指向自己", st.ID)
			}
		}
		if len(st.Outcomes) == 0 {
			return invalidf("步骤 %q 至少需要一个 outcome", st.ID)
		}
		names := map[string]bool{}
		for j := range st.Outcomes {
			oc := &st.Outcomes[j]
			oc.Name = strings.TrimSpace(oc.Name)
			if oc.Name == "" {
				return invalidf("步骤 %q 的第 %d 个 outcome 缺少 name", st.ID, j+1)
			}
			if names[oc.Name] {
				return invalidf("步骤 %q 的 outcome %q 重复", st.ID, oc.Name)
			}
			names[oc.Name] = true
			if len(oc.To) == 0 {
				return invalidf("步骤 %q 的 outcome %q 缺少 to", st.ID, oc.Name)
			}
			targets := map[string]bool{}
			for _, to := range oc.To {
				if to != EndTarget {
					if _, ok := seen[to]; !ok {
						return invalidf("步骤 %q 的 outcome %q 指向不存在的步骤 %q", st.ID, oc.Name, to)
					}
				}
				if targets[to] {
					return invalidf("步骤 %q 的 outcome %q 重复指向 %q", st.ID, oc.Name, to)
				}
				targets[to] = true
			}
			if oc.Limit == 0 {
				oc.Limit = lim.SendBack
			}
			if oc.Limit < 0 || oc.Limit > MaxSendBack {
				return invalidf("步骤 %q 的 outcome %q limit 必须在 0–%d 之间，当前为 %d", st.ID, oc.Name, MaxSendBack, oc.Limit)
			}
		}
	}
	return nil
}

// validatePermissionMode 校验步骤或任务权限模式取值。
func validatePermissionMode(mode string) error {
	switch strings.TrimSpace(mode) {
	case "", PermissionRead, PermissionWorkspace, PermissionAutoReview, PermissionFull:
		return nil
	default:
		return fmt.Errorf("permission %q 不受支持（可选 read / workspace / auto_review / full）", mode)
	}
}

// applyStepOptions 把 format 2 的 options 嵌套字段填入扁平字段；扁平字段已填写时优先。
func applyStepOptions(st *Step) {
	if st.Options == nil {
		return
	}
	opt := st.Options
	if st.ReviewOf == "" {
		st.ReviewOf = strings.TrimSpace(opt.ReviewOf)
	}
	if len(st.Tools) == 0 {
		st.Tools = append([]string(nil), opt.Tools...)
	}
	if st.Host == "" {
		st.Host = strings.TrimSpace(opt.Host)
	}
	if st.Project == "" {
		st.Project = strings.TrimSpace(opt.Project)
	}
	if st.Role == "" {
		st.Role = strings.TrimSpace(opt.Role)
	}
	if st.ModelHint == "" {
		st.ModelHint = strings.TrimSpace(opt.ModelHint)
	}
	if st.Permission == "" {
		st.Permission = strings.TrimSpace(opt.Permission)
	}
	if st.Agent == "" {
		st.Agent = strings.TrimSpace(opt.Agent)
	}
	if st.Model == "" {
		st.Model = strings.TrimSpace(opt.Model)
	}
	if st.Effort == "" {
		st.Effort = strings.TrimSpace(opt.Effort)
	}
}

// normalizeStepInput 清理输入步骤的配置并校验选项。
func normalizeStepInput(st *Step) {
	if st.Input == nil {
		return
	}
	st.Input.Placeholder = strings.TrimSpace(st.Input.Placeholder)
	clean := make([]string, 0, len(st.Input.Choices))
	for _, choice := range st.Input.Choices {
		choice = strings.TrimSpace(choice)
		if choice != "" {
			clean = append(clean, choice)
		}
	}
	st.Input.Choices = clean
}

// StepIndex 返回指定步骤在定义中的下标，不存在时返回 -1。
func (d *Definition) StepIndex(id string) int {
	for i := range d.Steps {
		if d.Steps[i].ID == id {
			return i
		}
	}
	return -1
}

// StepByID 返回指定步骤的入口指针；不存在时返回 nil。
func (d *Definition) StepByID(id string) *Step {
	i := d.StepIndex(id)
	if i < 0 {
		return nil
	}
	return &d.Steps[i]
}

// OutcomeByName 在步骤内按名称查找 outcome；不存在时返回 nil。
func (s *Step) OutcomeByName(name string) *Outcome {
	for i := range s.Outcomes {
		if s.Outcomes[i].Name == name {
			return &s.Outcomes[i]
		}
	}
	return nil
}

// NeedsHuman 表示该步骤是否需要人工操作（input / review 由用户直接给出结果，不拉起 Agent 会话）。
func (s *Step) NeedsHuman() bool {
	return s.Mode == ModeInput || s.Mode == ModeReview
}

// ArrowKey 生成箭头计数键：来源步骤、outcome 名称与目标步骤三者唯一确定一条箭头。
func ArrowKey(fromStep, outcome, toStep string) string {
	return fromStep + "|" + outcome + "|" + toStep
}

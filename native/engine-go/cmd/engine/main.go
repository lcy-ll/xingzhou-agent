// 行舟 Go 独立引擎入口：解析命令行运行模式、初始化存储与任务服务，并启动 stdio IPC 协议服务。
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"xingzhou-agent/native/engine-go/internal/bots"
	"xingzhou-agent/native/engine-go/internal/host"
	"xingzhou-agent/native/engine-go/internal/ipc"
	"xingzhou-agent/native/engine-go/internal/live"
	"xingzhou-agent/native/engine-go/internal/routines"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workflows"
)

const version = "0.4.0-beta.1"

type botRoutineDispatcher struct {
	chat *bots.ChatService
}

func (d botRoutineDispatcher) DispatchBotRoutine(botID, prompt string, target map[string]any) error {
	if d.chat == nil {
		return fmt.Errorf("Bot 对话服务尚未就绪")
	}
	_, err := d.chat.SendRoutineWithOptions(botID, prompt, bots.RoutineRunOptionsFromTarget(target))
	return err
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// run 按运行模式（core 真实持久化引擎或 mock 演示引擎）组装依赖并运行 IPC 主循环，退出前优雅回收任务。
func run() error {
	mode := flag.String("mode", "core", "运行模式，可选 core（live）或 mock")
	dataDir := flag.String("data-dir", os.Getenv("XINGZHOU_DATA_DIR"), "真实引擎的资料目录")
	flag.Parse()
	if *mode == "live" {
		*mode = "core"
	}
	if flag.NArg() != 0 || (*mode != "core" && *mode != "mock") {
		return fmt.Errorf("请使用 --mode core 或 --mode mock")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var service *task.Service
	var config *settings.Store
	var stores *host.Stores
	var wfExec *workflows.RunnerExecutor
	var liveRunner *live.Runner
	if *mode == "mock" {
		service = task.New(ctx, task.MockRunner{})
		service.SeedMock()
	} else {
		if *dataDir == "" {
			parent, err := os.UserConfigDir()
			if err != nil {
				return fmt.Errorf("找不到新版资料目录")
			}
			*dataDir = filepath.Join(parent, "行舟 Native")
		}
		db, err := storage.Open(*dataDir)
		if err != nil {
			return fmt.Errorf("无法打开新版 SQLite 资料: %w", err)
		}
		defer db.Close()
		stores = host.NewStores(db)
		runner, err := live.New(db)
		if err != nil {
			return err
		}
		liveRunner = runner
		stores.BotChat = bots.NewChatService(ctx, db, stores.Bots, runner)
		stores.BotChat.SetSSHStore(stores.SSH)
		wfExec = workflows.NewRunnerExecutor(ctx, db, runner)
		wfSvc := workflows.NewService(stores.Workflows, wfExec)
		wfExec.Bind(
			func(rctx context.Context, taskID string, in workflows.ReportInput) (workflows.Task, error) {
				return wfSvc.ReportStep(rctx, taskID, in)
			},
			func(rctx context.Context, taskID, roundID, message string) error {
				_, err := wfSvc.FailStepRound(rctx, taskID, roundID, message)
				return err
			},
		)
		stores.WorkflowSvc = wfSvc
		config = runner.Settings()
		service, err = task.NewPersistent(ctx, runner, db)
		if err != nil {
			return fmt.Errorf("无法恢复新版 SQLite 资料: %w", err)
		}
		service.SetBotLookup(stores.BotChat)
		routines.NewScheduler(stores.Routines, botRoutineDispatcher{chat: stores.BotChat}).Start(ctx)
	}
	server := ipc.New(service, *mode, version, config)
	server.SetHostStores(stores)
	if stores != nil && stores.BotChat != nil {
		stores.BotChat.SetEventSink(server.PushEvent)
		stores.BotChat.EnableInteractiveApproval()
	}
	err := server.Serve(ctx, os.Stdin, os.Stdout)
	stop()
	service.Wait()
	if stores != nil && stores.BotChat != nil {
		stores.BotChat.Wait()
	}
	if wfExec != nil {
		wfExec.Wait()
	}
	if liveRunner != nil {
		liveRunner.Close()
	}
	return err
}

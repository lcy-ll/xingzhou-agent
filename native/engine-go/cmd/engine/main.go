package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"xingzhou-agent/native/engine-go/internal/ipc"
	"xingzhou-agent/native/engine-go/internal/task"
)

const version = "0.1.0"

func main() {
	mode := flag.String("mode", "core", "运行模式，可选 core 或 mock")
	flag.Parse()
	if flag.NArg() != 0 || (*mode != "core" && *mode != "mock") {
		fmt.Fprintln(os.Stderr, "请使用 --mode core 或 --mode mock。")
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var runner task.Runner
	if *mode == "mock" {
		runner = task.MockRunner{}
	}
	service := task.New(ctx, runner)
	if *mode == "mock" {
		service.SeedMock()
	}
	if err := ipc.New(service, *mode, version).Serve(ctx, os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "引擎通信结束。")
		os.Exit(1)
	}
}

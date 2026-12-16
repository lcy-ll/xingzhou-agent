//go:build !darwin

package main

import "context"

func registerQuick(context.Context) {}
func notify(string)                 {}
func (a *App) CloseQuick()          {}

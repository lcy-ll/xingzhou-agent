//go:build !darwin || !cgo

package keychain

import "errors"

var unavailable = errors.New("系统钥匙串不可用")

func (System) Available() bool            { return false }
func (System) Get(string) (string, error) { return "", unavailable }
func (System) Put(string, string) error   { return unavailable }
func (System) Delete(string) error        { return unavailable }

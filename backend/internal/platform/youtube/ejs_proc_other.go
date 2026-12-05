//go:build !unix

package youtube

import "os/exec"

func configureWorkerProcAttr(_ *exec.Cmd) {}

func killWorkerProcessGroup(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}

package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	passwdFile = "/etc/passwd"
	groupFile  = "/etc/group"
	shadowFile = "/etc/shadow"
	homeBase   = "/home"
)

type Account struct {
	Name  string
	UID   int
	GID   int
	Home  string
	Shell string
}

// EnsureAccount finds or creates the leaf's user and makes sure its home exists and is writable.
// Images may be busybox, alpine or debian, so it edits /etc/passwd and /etc/group directly instead
// of relying on useradd or adduser.
func EnsureAccount(c ImageConfig) (Account, error) {
	entries, err := readColonFile(passwdFile)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Account{}, err
	}
	var found []string
	for _, e := range entries {
		if len(e) >= 7 && e[0] == c.User {
			found = e
			break
		}
	}
	if found == nil {
		for _, e := range entries {
			if len(e) >= 7 && e[2] == strconv.Itoa(c.UID) {
				log.Printf("user %q not in %s; using %q, which has uid %d", c.User, passwdFile, e[0], c.UID)
				found = e
				break
			}
		}
	}
	var a Account
	if found != nil {
		uid, err1 := strconv.Atoi(found[2])
		gid, err2 := strconv.Atoi(found[3])
		if err1 != nil || err2 != nil {
			return Account{}, fmt.Errorf("%s: bad entry for %s", passwdFile, found[0])
		}
		a = Account{Name: found[0], UID: uid, GID: gid, Home: found[5], Shell: found[6]}
		if c.Shell != "" && c.Shell != "/bin/sh" {
			a.Shell = c.Shell
		}
	} else {
		a = Account{Name: c.User, UID: c.UID, GID: c.UID, Home: filepath.Join(homeBase, c.User), Shell: c.Shell}
		if a.UID == 0 {
			a.Home = "/root"
		}
		gid, err := ensureGroup(groupFile, a.Name, a.GID)
		if err != nil {
			return Account{}, err
		}
		a.GID = gid
		line := fmt.Sprintf("%s:x:%d:%d:Glade user:%s:%s\n", a.Name, a.UID, a.GID, a.Home, a.Shell)
		if err := appendLine(passwdFile, line, 0o644); err != nil {
			return Account{}, err
		}
		if _, err := os.Stat(shadowFile); err == nil {
			if err := appendLine(shadowFile, a.Name+":!:19000:0:99999:7:::\n", 0o640); err != nil {
				return Account{}, err
			}
		}
		log.Printf("added user %s (uid %d, gid %d, home %s)", a.Name, a.UID, a.GID, a.Home)
	}
	if a.Shell == "" || !executable(a.Shell) {
		a.Shell = "/bin/sh"
	}
	if a.Home == "" || a.Home == "/" || a.Home == "/nonexistent" {
		a.Home = filepath.Join(homeBase, a.Name)
	}
	if err := ensureHome(a); err != nil {
		return Account{}, err
	}
	return a, nil
}

func ensureGroup(path, name string, gid int) (int, error) {
	entries, err := readColonFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return 0, err
	}
	for _, e := range entries {
		if len(e) >= 3 && e[2] == strconv.Itoa(gid) {
			return gid, nil
		}
	}
	for _, e := range entries {
		if len(e) >= 3 && e[0] == name {
			if g, err := strconv.Atoi(e[2]); err == nil {
				return g, nil
			}
		}
	}
	return gid, appendLine(path, fmt.Sprintf("%s:x:%d:\n", name, gid), 0o644)
}

func ensureHome(a Account) error {
	fi, err := os.Stat(a.Home)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(a.Home, 0o755); err != nil {
			return err
		}
		return os.Chown(a.Home, a.UID, a.GID)
	}
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return fmt.Errorf("home %s is not a directory", a.Home)
	}
	if uid, _, ok := fileOwner(fi); ok && uid != a.UID {
		return os.Chown(a.Home, a.UID, a.GID)
	}
	return nil
}

func readColonFile(path string) ([][]string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out [][]string
	for _, l := range strings.Split(string(b), "\n") {
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		out = append(out, strings.Split(l, ":"))
	}
	return out, nil
}

func appendLine(path, line string, mode os.FileMode) error {
	b, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	if len(b) > 0 && b[len(b)-1] != '\n' {
		line = "\n" + line
	}
	_, err = f.WriteString(line)
	return err
}

func executable(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0
}

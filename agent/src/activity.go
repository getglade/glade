package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// /proc reports times in USER_HZ, which the kernel fixes at 100 for userspace on every
// architecture Rex ships for (amd64, arm64).
const userHZ = 100

const procDir = "/proc"

// Each process's total is utime+stime plus cutime+cstime: the time of children it has reaped.
// That catches short-lived commands (a build's compiler runs) that start and exit between two
// samples, as long as one of the user's processes (a shell under Rex) reaps them. A child that
// was seen alive has had part of its time counted already, so when it vanishes under a living
// parent that part is subtracted. Time of processes reaped by anyone else (the agent as PID 1,
// say) after the last sample is not counted.
type CPUMeter struct {
	UID  int
	prev map[procKey]procSample
}

type procKey struct {
	pid   int
	start uint64
}

type procSample struct {
	total uint64
	ppid  int
}

func (m *CPUMeter) Sample() int64 {
	cur := map[procKey]procSample{}
	alive := map[int]bool{}
	ents, _ := os.ReadDir(procDir)
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		dir := filepath.Join(procDir, e.Name())
		fi, err := os.Stat(dir)
		if err != nil {
			continue
		}
		if uid, _, ok := fileOwner(fi); !ok || uid != m.UID {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, "stat"))
		if err != nil {
			continue
		}
		st, err := parseProcStat(string(b))
		if err != nil {
			continue
		}
		cur[procKey{pid, st.start}] = procSample{total: st.self + st.children, ppid: st.ppid}
		alive[pid] = true
	}
	var delta int64
	if m.prev != nil {
		for k, s := range cur {
			if p, ok := m.prev[k]; ok {
				delta += int64(s.total) - int64(p.total)
			} else {
				delta += int64(s.total)
			}
		}
		for k, p := range m.prev {
			if _, ok := cur[k]; !ok && alive[p.ppid] {
				delta -= int64(p.total)
			}
		}
	}
	m.prev = cur
	return max(delta, 0) * 1000 / userHZ
}

type procStat struct {
	ppid     int
	self     uint64
	children uint64
	start    uint64
}

// parseProcStat reads /proc/<pid>/stat. The command name in field 2 may hold spaces and
// parentheses, so fields are counted from the last ')'.
func parseProcStat(s string) (procStat, error) {
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return procStat{}, fmt.Errorf("bad stat")
	}
	f := strings.Fields(s[i+1:])
	// f[0] is field 3 (state): ppid is field 4, utime 14, stime 15, cutime 16, cstime 17,
	// starttime 22.
	if len(f) < 20 {
		return procStat{}, fmt.Errorf("short stat")
	}
	n := make([]uint64, 0, 5)
	for _, idx := range []int{11, 12, 13, 14, 19} {
		v, err := strconv.ParseUint(f[idx], 10, 64)
		if err != nil {
			return procStat{}, fmt.Errorf("bad stat field: %w", err)
		}
		n = append(n, v)
	}
	ppid, err := strconv.Atoi(f[1])
	if err != nil {
		return procStat{}, err
	}
	return procStat{ppid: ppid, self: n[0] + n[1], children: n[2] + n[3], start: n[4]}, nil
}

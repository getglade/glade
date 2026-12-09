package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
	"unsafe"
)

// The leaf is pixel art: each letter is one pixel, and each terminal cell shows two pixels stacked
// (the half-block characters ▀ and ▄). Letters:
//
//	. empty   o outline   d deep   g leaf   l lit   v vein   s stalk
//
// Pixels are square only when a cell is twice as tall as it is wide. Condensed fonts have taller
// cells, which squeeze the leaf, so there are two drawings: leafWide for cells up to about 2.2:1 and
// leafNarrow, drawn about 1.2 times wider, for taller ones. The cell size comes from the kernel's
// window size, which the terminal fills in (Rex does); when it is unknown, leafWide is used.
const leafWide = `
..............o..............
.............odo.............
............olddo............
...........ollvddo...........
...........ollvddo...........
..........olllvgddo..........
..........olllvgddo..........
..........olllvggdo..........
..........olllvggdo..........
..........olllvggddo.........
..oooooooollllvggddlooooooo..
oollllllllllllvgggllllllllloo
odvvllllllllllvggglllllllvvdo
.oddvvllllllllvggllllllvvddo.
.odddgvvvlllllvgllllvvvgdddo.
..odddgggvvlllvgllvvgggdddo..
...odddggggvvlvlvvgggddddo...
....odddgggglvvvlggggddoo....
.....oddlllllvgvllllldo......
......olllllvgggvlllllo......
......ollllvgggggvllllo......
......olllvgggggggvllllo.....
.....ollllvgdgdgdgvllllo.....
.....olllvddddsdddgvlllo.....
.....ollvdddoosoddddvllo.....
.....olvdddo..s.oodddvlo.....
.....oooooo...s...oooooo.....
..............ss.............
...............s.............
...............ss............
`

const leafNarrow = `
.................o.................
................odo................
...............olddo...............
..............ollvddo..............
.............olllvdddo.............
.............olllvgddo.............
............ollllvggddo............
............ollllvggddo............
............ollllvgggdo............
...........olllllvgggddo...........
..ooooooooollllllvgggddloooooooo...
oolllllllllllllllvggggllllllllllooo
odlvvllllllllllllvggglllllllllvvddo
.oddgvvvlllllllllvgglllllllvvvgddo.
.odddgggvvvllllllvggllllvvvgggdddo.
..odddgggggvvllllvglllvvggggddddo..
...oddddgggggvvvlvlvvvgggggdddoo...
....ooddddggggglvvvlgggggddddo.....
......oodgllllllvgvllllllgdoo......
........ollllllvgggvllllllo........
.......ollllllvgggggvllllllo.......
.......ollllvvgggggggvvllllo.......
......ollllvgggdgdgdgggvllllo......
......olllvggddddsddddggvlllo......
......ollvgddddoosooddddgvllo......
......olvddddoo..s..ooddddvlo......
......ooooooo....ss...ooooooo......
..................s................
..................s................
..................ss...............
`

var leafRGB = map[byte]string{
	'o': "18;62;32",
	'd': "40;108;52",
	'g': "66;146;68",
	'l': "108;186;88",
	'v': "186;232;140",
	's': "120;90;50",
}

var leaf256 = map[byte]string{
	'o': "22",
	'd': "65",
	'g': "71",
	'l': "114",
	'v': "193",
	's': "94",
}

type welcomeColor int

const (
	colorNone welcomeColor = iota
	color256
	color24bit
)

type welcomeOptions struct {
	Color   welcomeColor
	Columns int
	CellW   int
	CellH   int
}

type installTip struct {
	Command string
	Search  string
}

type welcomeFacts struct {
	Host    string
	OS      []string
	CPU     []string
	Disk    string
	User    []string
	Langs   []string
	Tools   []string
	Install *installTip
	NPM     bool
	Venv    bool
}

type welcomeStyle struct {
	bold  string
	dim   string
	cyan  string
	reset string
	fg    map[byte]string
	bg    map[byte]string
}

func runWelcome() int {
	w := bufio.NewWriter(os.Stdout)
	renderWelcome(w, welcomeOptionsNow(), gatherWelcomeFacts())
	w.Flush()
	return 0
}

// welcomeOptionsNow: WELCOME_COLOR=always forces colour and WELCOME_CELL=WxH (in pixels) sets the
// cell size, for previews.
func welcomeOptionsNow() welcomeOptions {
	var o welcomeOptions

	stdoutTTY := isTerminal(os.Stdout.Fd())
	if os.Getenv("WELCOME_COLOR") == "always" || (stdoutTTY && os.Getenv("NO_COLOR") == "") {
		switch os.Getenv("COLORTERM") {
		case "truecolor", "24bit":
			o.Color = color24bit
		default:
			o.Color = color256
		}
	}

	if n, err := strconv.Atoi(os.Getenv("COLUMNS")); err == nil && n > 0 {
		o.Columns = n
	} else if n := terminalColumns(); n > 0 {
		o.Columns = n
	} else {
		o.Columns = 80
	}

	if o.Color == colorNone {
		return o
	}
	if cell := os.Getenv("WELCOME_CELL"); cell != "" {
		ws, hs, _ := strings.Cut(cell, "x")
		w, errW := strconv.Atoi(ws)
		h, errH := strconv.Atoi(hs)
		if errW == nil && errH == nil {
			o.CellW, o.CellH = w, h
		}
	} else {
		o.CellW, o.CellH = terminalCell()
	}
	return o
}

func newWelcomeStyle(c welcomeColor) welcomeStyle {
	s := welcomeStyle{fg: map[byte]string{}, bg: map[byte]string{}}
	if c == colorNone {
		return s
	}

	s.bold = "\x1b[1m"
	s.dim = "\x1b[2m"
	s.cyan = "\x1b[36m"
	s.reset = "\x1b[0m"
	for k := range leafRGB {
		if c == color24bit {
			s.fg[k] = "\x1b[38;2;" + leafRGB[k] + "m"
			s.bg[k] = "\x1b[48;2;" + leafRGB[k] + "m"
		} else {
			s.fg[k] = "\x1b[38;5;" + leaf256[k] + "m"
			s.bg[k] = "\x1b[48;5;" + leaf256[k] + "m"
		}
	}
	return s
}

func leafPixels(o welcomeOptions) []string {
	drawing := leafWide
	if o.CellW > 0 && o.CellH > 0 && o.CellH*10 > o.CellW*22 {
		drawing = leafNarrow
	}

	var rows []string
	for _, line := range strings.Split(drawing, "\n") {
		if line != "" {
			rows = append(rows, line)
		}
	}
	return rows
}

func leafLines(px []string, s welcomeStyle) []string {
	var lines []string
	for y := 0; y < len(px); y += 2 {
		top := px[y]
		bot := ""
		if y+1 < len(px) {
			bot = px[y+1]
		}

		var b strings.Builder
		for x := 0; x < len(top); x++ {
			t := top[x]
			u := byte('.')
			if x < len(bot) {
				u = bot[x]
			}

			switch {
			case t == '.' && u == '.':
				b.WriteString(" ")
			case u == '.':
				b.WriteString(s.fg[t] + "▀" + s.reset)
			case t == '.':
				b.WriteString(s.fg[u] + "▄" + s.reset)
			default:
				b.WriteString(s.fg[t] + s.bg[u] + "▀" + s.reset)
			}
		}
		lines = append(lines, b.String())
	}
	return lines
}

// wrapParts joins parts with sep, starting a new line before a part that would pass width.
func wrapParts(parts []string, sep string, width int) []string {
	var lines []string
	line := ""
	for _, p := range parts {
		switch {
		case line == "":
			line = p
		case utf8.RuneCountInString(line+sep+p) <= width:
			line += sep + p
		default:
			lines = append(lines, line)
			line = p
		}
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

func renderWelcome(w io.Writer, o welcomeOptions, f welcomeFacts) {
	s := newWelcomeStyle(o.Color)
	px := leafPixels(o)
	leafWidth := len(px[0])
	// the leaf, three spaces, and the longest fact line (about 45 columns), with a 2-column margin
	beside := o.Color != colorNone && o.Columns >= leafWidth+50

	valueWidth := o.Columns - 2 - 8
	if beside {
		valueWidth -= leafWidth + 3
	}

	fact := func(label string, parts []string, sep string) []string {
		var out []string
		for i, line := range wrapParts(parts, sep, valueWidth) {
			if i > 0 {
				label = ""
			}
			out = append(out, fmt.Sprintf("%s%-8s%s%s", s.dim, label, s.reset, line))
		}
		return out
	}

	title := "Welcome to " + f.Host
	info := []string{
		"",
		s.bold + title + s.reset,
		s.dim + strings.Repeat("─", utf8.RuneCountInString(title)) + s.reset,
		"Your leaf: your own Linux machine,",
		"kept until you remove it with glade rm.",
		"",
	}
	info = append(info, fact("OS", f.OS, " · ")...)
	info = append(info, fact("CPU", f.CPU, " · ")...)
	if f.Disk != "" {
		info = append(info, fact("Disk", []string{f.Disk + " free"}, " · ")...)
	}
	info = append(info, fact("User", f.User, " · ")...)
	info = append(info, fact("Langs", f.Langs, " · ")...)
	info = append(info, fact("Tools", f.Tools, " ")...)

	fmt.Fprintln(w)
	if beside {
		leaf := leafLines(px, s)
		n := max(len(leaf), len(info))
		for i := 0; i < n; i++ {
			l := strings.Repeat(" ", leafWidth)
			if i < len(leaf) {
				l = leaf[i]
			}
			r := ""
			if i < len(info) {
				r = info[i]
			}
			fmt.Fprintf(w, "  %s   %s\n", l, r)
		}
	} else {
		for _, line := range info[1:] {
			fmt.Fprintf(w, "  %s\n", line)
		}
	}

	tip := func(label, text string) {
		fmt.Fprintf(w, "  %s%-10s%s%s\n", s.dim, label, s.reset, text)
	}
	code := func(c string) string {
		return s.cyan + c + s.reset
	}
	dim := func(t string) string {
		return s.dim + t + s.reset
	}

	npm := code("npm i -g <package>")
	venv := code("python3 -m venv .venv")
	var install []string
	if f.Install != nil {
		line := code(f.Install.Command)
		if f.Install.Search != "" {
			line += "   " + dim("(find one: "+f.Install.Search+")")
		}
		install = append(install, line)
	}
	switch {
	case f.NPM && f.Venv:
		install = append(install, npm+" "+dim("works without sudo ·")+" "+venv)
	case f.NPM:
		install = append(install, npm+" "+dim("works without sudo"))
	case f.Venv:
		install = append(install, venv+" "+dim("for Python packages"))
	}

	fmt.Fprintln(w)
	for i, line := range install {
		label := ""
		if i == 0 {
			label = "Install"
		}
		tip(label, line)
	}
	tip("Sleep", "your leaf stops when idle and wakes when you come back")
	tip("Delete", code("glade rm <leaf>")+" deletes a leaf "+s.bold+"and its files"+s.reset+"; closing its last session only stops it")
	dot := " " + dim("·") + " "
	leaves := code("glade ls") + dot + code("glade new") + dot + code("glade whoami")
	tip("Leaves", leaves+" "+dim("(glade help for more)"))
	fmt.Fprintln(w)
	fmt.Fprintf(w, "  %s%s%s\n", dim("Run "), code("welcome"), dim(" to see this again."))
	fmt.Fprintln(w)
}

const (
	memInfoFile = "/proc/meminfo"
	cgroupDir   = "/sys/fs/cgroup"
	// probeTimeout bounds every command the welcome screen runs (versions, sudo), so a slow binary
	// can't hold up a login shell.
	probeTimeout = 120 * time.Millisecond
)

var osReleaseFiles = []string{"/etc/os-release", "/usr/lib/os-release"}

type language struct {
	bin  string
	name string
	args []string
}

var welcomeLanguages = []language{
	{"python3", "python", []string{"-V"}},
	{"node", "node", []string{"-v"}},
	{"bun", "bun", []string{"--version"}},
	{"deno", "deno", []string{"--version"}},
	{"go", "go", []string{"version"}},
	{"rustc", "rust", []string{"-V"}},
	{"ruby", "ruby", []string{"-v"}},
	{"php", "php", []string{"-v"}},
	{"java", "java", []string{"-version"}},
	{"gcc", "gcc", []string{"-dumpversion"}},
	{"clang", "clang", []string{"--version"}},
	{"zig", "zig", []string{"version"}},
}

var welcomeTools = []string{
	"git", "gh", "rg", "fd", "jq", "yq", "fzf", "sqlite3", "make", "curl", "wget", "tmux",
	"vim", "nvim", "nano", "emacs", "htop", "docker",
}

// Container images of Debian, Ubuntu and Arch ship without package lists, so apt-get needs an update
// first and pacman a sync (-Syu: Arch supports no partial upgrades).
var packageManagers = []struct {
	bin     string
	install string
	search  string
}{
	{"apk", "{sudo}apk add <package>", "apk search <name>"},
	{"apt-get", "{sudo}apt-get update && {sudo}apt-get install <package>", ""},
	{"dnf", "{sudo}dnf install <package>", "dnf search <name>"},
	{"yum", "{sudo}yum install <package>", "yum search <name>"},
	{"pacman", "{sudo}pacman -Syu <package>", "pacman -Ss <name>"},
	{"zypper", "{sudo}zypper install <package>", "zypper search <name>"},
}

var versionPatterns = []*regexp.Regexp{regexp.MustCompile(`\d+\.\d+`), regexp.MustCompile(`\d+`)}

func gatherWelcomeFacts() welcomeFacts {
	var f welcomeFacts

	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()

	var wg sync.WaitGroup
	versions := make([]string, len(welcomeLanguages))
	paths := make([]string, len(welcomeLanguages))
	for i, l := range welcomeLanguages {
		path, err := exec.LookPath(l.bin)
		if err != nil {
			continue
		}
		paths[i] = path
		wg.Go(func() {
			versions[i] = probeVersion(ctx, path, l.args)
		})
	}

	uid := os.Getuid()
	sudo, _ := exec.LookPath("sudo")
	sudoNoPassword := false
	if uid != 0 && sudo != "" {
		wg.Go(func() {
			sudoNoPassword = probeRuns(ctx, sudo, "-n", "true")
		})
	}

	f.Host, _ = os.Hostname()
	f.OS = []string{osPrettyName()}
	if arch := machineArch(); arch != "" {
		f.OS = append(f.OS, arch)
	}

	cpus := cpuCount()
	if cpus == 1 {
		f.CPU = []string{"1 core"}
	} else {
		f.CPU = []string{fmt.Sprintf("%d cores", cpus)}
	}
	if mem := memoryBytes(); mem > 0 {
		f.CPU = append(f.CPU, formatBytes(mem)+" memory")
	}

	home := os.Getenv("HOME")
	if free := freeBytes(home); free > 0 {
		f.Disk = formatBytes(free)
	}

	for _, t := range welcomeTools {
		if _, err := exec.LookPath(t); err == nil {
			f.Tools = append(f.Tools, t)
		}
	}

	if _, err := exec.LookPath("npm"); err == nil {
		f.NPM = userPrefix(home, firstNonEmpty(os.Getenv("NPM_CONFIG_PREFIX"), os.Getenv("npm_config_prefix")))
	}

	wg.Wait()

	for i, l := range welcomeLanguages {
		if paths[i] == "" {
			continue
		}
		f.Langs = append(f.Langs, strings.TrimSpace(l.name+" "+versions[i]))
		if l.bin == "python3" && versions[i] != "" {
			f.Venv = hasVenv(paths[i], versions[i])
		}
	}

	name := currentUserName()
	f.User = []string{name}
	if uid != 0 && sudoNoPassword {
		f.User = append(f.User, "sudo, no password")
	}

	if uid != 0 && !sudoNoPassword {
		return f
	}
	sudoPrefix := ""
	if uid != 0 {
		sudoPrefix = "sudo "
	}
	for _, pm := range packageManagers {
		if _, err := exec.LookPath(pm.bin); err == nil {
			command := strings.ReplaceAll(pm.install, "{sudo}", sudoPrefix)
			f.Install = &installTip{Command: command, Search: pm.search}
			break
		}
	}
	return f
}

func probeOutput(ctx context.Context, path string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.WaitDelay = 20 * time.Millisecond
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func probeVersion(ctx context.Context, path string, args []string) string {
	out, err := probeOutput(ctx, path, args...)
	if err != nil {
		return ""
	}
	for _, p := range versionPatterns {
		if v := p.FindString(out); v != "" {
			return v
		}
	}
	return ""
}

func probeRuns(ctx context.Context, path string, args ...string) bool {
	_, err := probeOutput(ctx, path, args...)
	return err == nil
}

func osPrettyName() string {
	for _, file := range osReleaseFiles {
		vals, err := parseOSRelease(file)
		if err != nil {
			continue
		}
		return firstNonEmpty(vals["PRETTY_NAME"], vals["NAME"], "Linux")
	}
	return "Linux"
}

// parseOSRelease reads os-release(5): KEY=value lines, values optionally in single or double
// quotes, with backslash escapes inside double quotes.
func parseOSRelease(path string) (map[string]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	vals := map[string]string{}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		vals[k] = unquoteOSRelease(v)
	}
	return vals, nil
}

func unquoteOSRelease(v string) string {
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return v[1 : len(v)-1]
	}
	if len(v) < 2 || v[0] != '"' || v[len(v)-1] != '"' {
		return v
	}

	var b strings.Builder
	inner := v[1 : len(v)-1]
	for i := 0; i < len(inner); i++ {
		if inner[i] == '\\' && i+1 < len(inner) {
			i++
		}
		b.WriteByte(inner[i])
	}
	return b.String()
}

func cpuCount() int {
	n := runtime.NumCPU()
	data, err := os.ReadFile(filepath.Join(cgroupDir, "cpu.max"))
	if err != nil {
		return n
	}

	fields := strings.Fields(string(data))
	if len(fields) != 2 {
		return n
	}
	quota, errQ := strconv.ParseInt(fields[0], 10, 64)
	period, errP := strconv.ParseInt(fields[1], 10, 64)
	if errQ != nil || errP != nil || quota <= 0 || period <= 0 {
		return n
	}

	limit := int((quota + period - 1) / period)
	if limit < n {
		return limit
	}
	return n
}

func memoryBytes() int64 {
	var total int64
	if data, err := os.ReadFile(memInfoFile); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			rest, ok := strings.CutPrefix(line, "MemTotal:")
			if !ok {
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) > 0 {
				kb, _ := strconv.ParseInt(fields[0], 10, 64)
				total = kb * 1024
			}
			break
		}
	}

	if data, err := os.ReadFile(filepath.Join(cgroupDir, "memory.max")); err == nil {
		limit, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
		if err == nil && limit > 0 && (total == 0 || limit < total) {
			total = limit
		}
	}
	return total
}

func freeBytes(dir string) int64 {
	if dir == "" {
		return 0
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0
	}
	return int64(uint64(st.Bavail) * uint64(st.Bsize))
}

func formatBytes(n int64) string {
	const gib = 1 << 30
	const mib = 1 << 20
	switch {
	case n >= 10*gib:
		return fmt.Sprintf("%.0f GB", float64(n)/gib)
	case n >= gib:
		return fmt.Sprintf("%.1f GB", float64(n)/gib)
	default:
		return fmt.Sprintf("%.0f MB", float64(n)/mib)
	}
}

func currentUserName() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return firstNonEmpty(os.Getenv("USER"), os.Getenv("LOGNAME"), strconv.Itoa(os.Getuid()))
}

func userPrefix(home, prefix string) bool {
	if home == "" || prefix == "" {
		return false
	}
	rel, err := filepath.Rel(home, prefix)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, "../")
}

// hasVenv says whether `python3 -m venv` can work: Debian and Ubuntu split ensurepip, which venv
// needs, into a separate package.
func hasVenv(python, version string) bool {
	resolved, err := filepath.EvalSymlinks(python)
	if err != nil {
		resolved = python
	}
	lib := filepath.Join(filepath.Dir(filepath.Dir(resolved)), "lib", "python"+version)
	for _, mod := range []string{"venv", "ensurepip"} {
		if _, err := os.Stat(filepath.Join(lib, mod, "__init__.py")); err != nil {
			return false
		}
	}
	return true
}

// winsize reads the TIOCGWINSZ ioctl's struct winsize: rows, columns, x and y pixels.
func winsize(fd uintptr) ([4]uint16, bool) {
	var ws [4]uint16
	req := uintptr(syscall.TIOCGWINSZ)
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(unsafe.Pointer(&ws)))
	return ws, errno == 0
}

func isTerminal(fd uintptr) bool {
	_, ok := winsize(fd)
	return ok
}

func terminalColumns() int {
	for _, fd := range []uintptr{1, 2} {
		if ws, ok := winsize(fd); ok && ws[1] > 0 {
			return int(ws[1])
		}
	}
	tty, err := os.OpenFile("/dev/tty", os.O_RDONLY|syscall.O_NOCTTY, 0)
	if err != nil {
		return 0
	}
	defer tty.Close()
	if ws, ok := winsize(tty.Fd()); ok {
		return int(ws[1])
	}
	return 0
}

func terminalCell() (int, int) {
	tty, err := os.OpenFile("/dev/tty", os.O_RDONLY|syscall.O_NOCTTY, 0)
	if err != nil {
		return 0, 0
	}
	defer tty.Close()

	ws, ok := winsize(tty.Fd())
	rows, cols, xpx, ypx := int(ws[0]), int(ws[1]), int(ws[2]), int(ws[3])
	if !ok || rows == 0 || cols == 0 || xpx == 0 || ypx == 0 {
		return 0, 0
	}
	return xpx / cols, ypx / rows
}

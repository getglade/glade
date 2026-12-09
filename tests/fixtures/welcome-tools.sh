#!/bin/sh
# Stand-ins for what the welcome screen looks for on PATH, made inside a leaf under
# /tmp/welcome-tools: bin (languages, a slow ruby, a sudo that needs no password, dnf),
# bin-no-sudo (the same with a sudo that asks for a password, and apt-get) and every-tool
# (each tool the screen lists).
set -eu
root=/tmp/welcome-tools
rm -rf "$root"

script() {
	printf '#!/bin/sh\n%s\n' "$2" >"$1"
	chmod 755 "$1"
}

mkdir -p "$root/bin" "$root/every-tool"
for module in venv ensurepip; do
	mkdir -p "$root/lib/python3.12/$module"
	: >"$root/lib/python3.12/$module/__init__.py"
done

script "$root/bin/python3" 'echo "Python 3.12.7"'
script "$root/bin/node" 'echo v22.11.0'
script "$root/bin/gcc" 'echo 12'
script "$root/bin/ruby" '/bin/sleep 5; echo "ruby 3.3.0"'
script "$root/bin/sudo" '[ "$*" = "-n true" ]'
for name in npm git jq dnf; do
	script "$root/bin/$name" 'exit 0'
done

cp -R "$root/bin" "$root/bin-no-sudo"
script "$root/bin-no-sudo/sudo" 'exit 1'
script "$root/bin-no-sudo/apt-get" 'exit 0'

for name in git gh rg fd jq yq fzf sqlite3 make curl wget tmux vim nvim nano emacs htop docker; do
	script "$root/every-tool/$name" 'exit 0'
done

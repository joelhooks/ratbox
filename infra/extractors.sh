#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C
root="${1:-$HOME/.local/lib/ratbox/extractors}"
test ! -e "$root" || { echo "Refusing to replace the existing parser directory" >&2; exit 1; }
base=$(dirname "$root")
mkdir -p "$base"
staging=$(mktemp -d "$base/extract.XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT
cd "$staging"
packages=(poppler-utils tesseract-ocr tesseract-ocr-eng)
apt-get --simulate --no-install-recommends install "${packages[@]}" > plan
mapfile -t required < <({ printf '%s\n' "${packages[@]}"; awk '$1=="Inst" {print $2}' plan; } | sort -u)
apt-get download "${required[@]}" > download.log
mkdir unpacked
for file in *.deb; do
  dpkg-deb --extract "$file" unpacked
  dpkg-deb --show "$file" >> unpacked/packages.txt
done
LD_LIBRARY_PATH="$staging/unpacked/usr/lib/$(uname -m)-linux-gnu"
export LD_LIBRARY_PATH
unpacked/usr/bin/pdftotext -v
unpacked/usr/bin/tesseract --version | head -n 1
test -f "$(find unpacked/usr/share -name eng.traineddata -print -quit)"
mv unpacked "$root"

#!/bin/sh

# Builds DUP client packages. Optionally creates a git tag to record deployment
# of the package to Outfront.

set -eu

# Always operate from the repository root so the script works regardless of the
# directory it is invoked from.
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(dirname -- "$script_dir")
cd "$repo_root"

is_force=false
is_tagged=false
release_num=0

bold() {
  bold=$(tput bold)
  reset=$(tput sgr0)
  echo "${bold}${1}${reset}"
}

# Portable in-place substitution (the script historically used BSD `sed -i ""`,
# which is not accepted by GNU sed on Linux).
sed_substitute() {
  expression=$1
  shift
  for file in "$@"; do
    tmp="${file}.sed-tmp.$$"
    sed -e "$expression" "$file" > "$tmp"
    mv "$tmp" "$file"
  done
}

# Create a ZIP archive with the same entry layout as `zip -qr <archive> <paths>`.
# Prefer Info-ZIP when it is available; fall back to the Python standard library
# so the packaging command still works in environments without the `zip` binary.
zip_archive() {
  archive=$1
  shift
  if command -v zip >/dev/null 2>&1; then
    zip -qr "$archive" "$@"
  else
    python3 -I - "$archive" "$@" <<'PY_ZIP'
import os
import sys
import zipfile

archive = sys.argv[1]
paths = sys.argv[2:]
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for path in paths:
        if os.path.isdir(path):
            for root, dirnames, filenames in os.walk(path):
                dirnames.sort()
                for filename in sorted(filenames):
                    full_path = os.path.join(root, filename)
                    # Arc names stay relative to the staging directory, e.g.
                    # `images/GL-B-device.svg` and `fonts/Inter-Regular.woff2`.
                    zf.write(full_path, full_path)
        elif os.path.isfile(path):
            zf.write(path, path)
        else:
            raise SystemExit(f"zip fallback: missing path: {path}")
PY_ZIP
  fi
}

while getopts "fhn:t" opt; do
  case $opt in
  h)
    echo "Options:"
    echo "-h        Show this help"
    echo "-n <num>  Specify a release number for this date (default 0)"
    echo "-t        Create/push a git tag to record deployment of this version"
    echo "-f        Force-push/overwrite the git tag"
    exit
    ;;
  f) is_force=true;;
  n) release_num=$OPTARG;;
  t) is_tagged=true;;
  *)
    >&2 echo "ℹ️ Run with $(bold "-h") for valid options"
    exit 1
    ;;
  esac
done

client_path=assets
if $is_tagged && ! git diff-index --quiet HEAD $client_path; then
  >&2 echo "❌ Refusing to tag a release with uncommitted changes"
  >&2 echo "ℹ️ Commit or stash changes in $(bold $client_path) or run without $(bold "-t")"
  exit 1
fi

version=$(date +%Y.%m.%d).$release_num
tag=dup-$version
prev_tagged_sha=""
head_sha=$(git rev-parse --short HEAD)

if ! $is_tagged; then
  echo "ℹ️ Not creating a release tag (request with $(bold "-t"))"
elif ! [ "$(git tag -l $tag)" ]; then
  echo "ℹ️ Release tag $(bold $tag) will be created"
else
  prev_tagged_sha=$(git rev-parse --short $tag)

  if [ $head_sha = $prev_tagged_sha ]; then
    echo "ℹ️ Release tag $(bold $tag) already exists and points to HEAD"
    is_tagged=false
  elif $is_force; then
    echo "⚠️ Release tag $(bold $tag) already exists and will be overwritten"
  else
    >&2 echo "❌ Release tag $(bold $tag) already exists"
    >&2 echo "ℹ️ Overwrite with $(bold "-f") or choose a different release number with $(bold "-n <num>")"
    exit 1
  fi
fi

npm --prefix assets run deploy:dup

outdir=priv/packaged
# The DUP webpack build writes to its own directory (see DUP_STATIC_PATH in
# assets/webpack.config.js). It is separate from the web publish directory
# `priv/static`, so repackaging devices never changes the web deliverables.
dup_build=priv/dup_static
rm -r $outdir 2> /dev/null || :
mkdir -p $outdir

# Stage exactly the runtime files the device needs. Source maps have already
# been removed by the webpack cleanup plugin; only the concrete bundles, the
# copied static assets (images), the emitted local fonts and the preview are
# copied here.
cp "$dup_build/packaged_dup.css" "$outdir/"
cp "$dup_build/js/packaged_dup.js" "$outdir/"
cp -r "$dup_build/fonts" "$outdir/fonts"
cp -r "$dup_build/images" "$outdir/images"
cp priv/dup_preview.png "$outdir/"

# Terser/CssMinimizer extract license attribution next to the bundles. Keep those
# files with the package (they are not source maps) when the build emits them.
license_files=""
for license_file in packaged_dup.js.LICENSE.txt packaged_dup.css.LICENSE.txt; do
  if [ -f "$dup_build/js/$license_file" ]; then
    cp "$dup_build/js/$license_file" "$outdir/"
    license_files="$license_files $license_file"
  elif [ -f "$dup_build/$license_file" ]; then
    cp "$dup_build/$license_file" "$outdir/"
    license_files="$license_files $license_file"
  fi
done

cd $outdir

# Defense in depth: source maps must never ship in a device ZIP and the
# delivered JS/CSS must not reference a mapping URL. The webpack cleanup plugin
# already guarantees this, but fail the packaging run rather than emit a
# non-compliant package if a map or reference somehow survives.
find . -type f -name '*.map' -delete
if find . -type f -name '*.map' | grep -q .; then
  >&2 echo "❌ Refusing to package: source map file remains in the staging directory"
  exit 1
fi
if grep -q "sourceMappingURL" packaged_dup.js packaged_dup.css 2>/dev/null; then
  >&2 echo "❌ Refusing to package: sourceMappingURL reference remains in packaged JS/CSS"
  exit 1
fi

rotation_index=0
# Top-level archive entries. `$license_files` is intentionally unquoted so the
# optional LICENSE attribution files expand as separate arguments.
zip_paths="fonts images dup-app.html dup_preview.png packaged_dup.css packaged_dup.js${license_files} template.json"
while [ $rotation_index -le 2 ]; do
  cp "$repo_root/priv/dup-app.html" dup-app.html
  cp "$repo_root/priv/dup_template.json" template.json
  sed_substitute "s/%rotation%/$rotation_index/" dup-app.html template.json
  sed_substitute "s/%version%/$version/" dup-app.html
  zip_archive "dup-app-$rotation_index-v$version.zip" $zip_paths

  rotation_index=$((rotation_index + 1))
done

echo
echo "📦 Packages built in: $(bold $outdir)"

if $is_tagged; then
  opts=""
  if $is_force; then opts="-f"; fi

  git tag $opts $tag > /dev/null

  if [ -n "$prev_tagged_sha" ]; then
    echo "⚠️ Updated tag $(bold $tag) to $(bold $head_sha) (was $(bold $prev_tagged_sha))"
  else
    echo "🏷️ Tag $(bold $tag) created at $(bold $head_sha)"
  fi

  git push --quiet $opts origin $tag

  echo "📤 Tag pushed to origin"
fi

#!/usr/bin/env bash
# Puts this code in a fork on your own GitHub account, and lets GitHub build a signed APK.
# Run it on your own Mac: it makes the release key there. A second run publishes the next build.
set -euo pipefail

upstream="thomaschristopherking/conductor-android"
key_dir="$HOME/.conductor-android"
keystore="$key_dir/release.jks"
password_file="$key_dir/password"

cd "$(dirname "$0")/.."
for tool in git gh keytool; do
  command -v "$tool" > /dev/null || { echo "Install $tool first." >&2; exit 1; }
done
gh auth status > /dev/null || { echo "Sign in first: gh auth login -s workflow" >&2; exit 1; }

owner=$(gh api user --jq .login)
fork="$owner/conductor-android"

echo "1/5 Fork $upstream to $fork (a fork of a public repository is public)"
gh repo view "$fork" > /dev/null 2>&1 || gh repo fork "$upstream" --clone=false
for _ in 1 2 3 4 5 6 7 8 9 10; do
  gh repo view "$fork" > /dev/null 2>&1 && break
  sleep 3
done
# The in-app update button must look at your builds, not at someone else's.
releases="app/src/main/java/build/conductor/android/client/data/github/AppReleases.kt"
if ! grep -q "RepositoryName(\"$owner\"" "$releases"; then
  sed -i.bak -E "s/RepositoryName\(\"[^\"]+\"/RepositoryName(\"$owner\"/" "$releases" && rm "$releases.bak"
  git commit -q -s -m "Look for updates in $fork" -- "$releases"
fi

echo "2/5 Push the code"
gh auth setup-git
git remote remove origin 2> /dev/null || true
git remote add origin "https://github.com/$fork.git"
# The download has only the newest history. The fork has the rest.
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then git fetch --unshallow --quiet origin; fi
git push -u origin HEAD:main

echo "3/5 Release key"
if [ ! -f "$keystore" ]; then
  mkdir -p "$key_dir" && chmod 700 "$key_dir"
  (umask 077 && openssl rand -hex 24 > "$password_file")
  keytool -genkeypair -keystore "$keystore" -storetype PKCS12 -alias conductor -keyalg RSA -keysize 4096 -validity 10000 \
    -dname "CN=Conductor for Android" -storepass:file "$password_file" -keypass:file "$password_file"
  chmod 600 "$keystore"
fi
fingerprint=$(keytool -list -v -keystore "$keystore" -alias conductor -storepass:file "$password_file" | sed -n 's/^.*SHA256: //p' | head -1)
base64 < "$keystore" | gh secret set RELEASE_KEYSTORE_BASE64 -R "$fork"
tr -d '\n' < "$password_file" | gh secret set RELEASE_STORE_PASSWORD -R "$fork"
tr -d '\n' < "$password_file" | gh secret set RELEASE_KEY_PASSWORD -R "$fork"
gh secret set RELEASE_KEY_ALIAS -R "$fork" --body conductor
gh variable set RELEASE_CERT_SHA256 -R "$fork" --body "$fingerprint"

echo "4/5 Turn on GitHub Actions"
if ! gh api -X PUT "repos/$fork/actions/permissions" -F enabled=true -f allowed_actions=all > /dev/null || ! gh workflow enable release.yml -R "$fork"; then
  read -r -p "Open https://github.com/$fork/actions, turn on the workflows, then press Enter. "
fi

echo "5/5 Publish a build"
last=$(gh api --paginate "repos/$fork/git/matching-refs/tags/v0.1.0-release." --jq '.[].ref' | sed 's/.*\.//' | sort -n | tail -1)
tag="v0.1.0-release.$((${last:-18} + 1))"
gh release create "$tag" -R "$fork" --target main --prerelease --title "Conductor for Android ($tag)" --notes "Pairs with local Conductor workspaces on a Mac."

echo
echo "GitHub now tests and builds the app. Follow it here: https://github.com/$fork/actions"
echo "When it is done, open this on the phone:              https://github.com/$fork/releases/tag/$tag"
echo "Back up $key_dir. Without that key, no later build can update the installed app."

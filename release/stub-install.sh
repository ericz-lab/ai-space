#!/bin/sh
# Published as the release's `install.sh` (release.yml), where `curl -fsSL https://ai-space.me/install.sh | bash`,
# AI Space Desktop clients from before the Server moved inside them, and `space upgrade` of older
# Servers still look. A release no longer carries a Server archive of its own: AI Space Desktop
# carries the Server and installs it (docs/release.md). This only says so and fails, installing nothing.
cat >&2 <<'TEXT'
AI Space is now installed with AI Space Desktop, which carries the Server and installs
or updates it when it starts. Download it for this computer:

  https://github.com/ericz-lab/ai-space/releases/latest
  https://ai-space.me

On a headless Linux machine, run the Server from source instead (docs/install.md):

  git clone https://github.com/ericz-lab/ai-space.git ~/.ai-space/core && bash ~/.ai-space/core/deploy/install.sh

Nothing was installed.
TEXT
exit 1

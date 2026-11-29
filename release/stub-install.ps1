# Published as the release's `install.ps1` (release.yml), where `irm https://ai-space.me/install.ps1 | iex`,
# AI Space Desktop clients from before the Server moved inside them, and `space upgrade` of older
# Servers still look. A release no longer carries a Server archive of its own: AI Space Desktop
# carries the Server and installs it (docs/release.md). This only says so and fails, installing nothing.
# It ends with `throw`, not `exit 1`: run with -File that is exit code 1 all the same, and under
# `irm | iex` it does not close the PowerShell window the person typed into.
Write-Host @'
AI Space is now installed with AI Space Desktop, which carries the Server and installs
or updates it when it starts. Download it for this computer:

  https://github.com/ericz-lab/ai-space/releases/latest
  https://ai-space.me

On a headless Linux machine, run the Server from source instead (docs/install.md):

  git clone https://github.com/ericz-lab/ai-space.git ~/.ai-space/core && bash ~/.ai-space/core/deploy/install.sh
'@
throw "ai-space install: nothing was installed; download AI Space Desktop from https://github.com/ericz-lab/ai-space/releases/latest"

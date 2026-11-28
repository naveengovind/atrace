/** The Homebrew formula for a release (copied into naveengovind/homebrew-tap). */
const REPO = "naveengovind/atrace"

export function formula(version: string, sums: Record<string, string>): string {
  const asset = (os: string, arch: string) => {
    const f = `atrace-${os}-${arch}.tar.gz`
    if (!sums[f]) throw new Error(`no checksum for ${f}`)
    return `    url "https://github.com/${REPO}/releases/download/v${version}/${f}"\n    sha256 "${sums[f]}"`
  }
  return `# atrace: trace viewer for coding-agent sessions.
# Made by scripts/formula.ts in ${REPO} at each release; change it there.
class Atrace < Formula
  desc "Trace viewer for coding-agent sessions, rebuilt from their on-disk transcripts"
  homepage "https://github.com/${REPO}"
  version "${version}"

  on_macos do
    on_arm do
${asset("darwin", "arm64")}
    end
    on_intel do
${asset("darwin", "x64")}
    end
  end
  on_linux do
    on_arm do
${asset("linux", "arm64")}
    end
    on_intel do
${asset("linux", "x64")}
    end
  end

  livecheck do
    url :stable
    strategy :github_latest
  end

  def install
    bin.install "atrace"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/atrace --version").strip
  end
end
`
}

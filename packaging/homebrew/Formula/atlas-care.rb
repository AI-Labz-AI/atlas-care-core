class AtlasCare < Formula
  desc "Read-only local diagnostics for macOS"
  homepage "https://github.com/AI-Labz-AI/atlas-care-core"
  url "https://github.com/AI-Labz-AI/atlas-care-core/releases/download/v0.1.1/atlas-care-core-0.1.1.tgz"
  sha256 "30bcc375d2da0b7b4e471072d6831b9b9c2ea853c9eb81fa2bf7f743fd610010"
  license "MIT"

  depends_on :macos
  depends_on "node@22"

  def install
    libexec.install "bin", "src", "package.json"
    doc.install "LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"
    (bin/"atlas-care").write <<~SH
      #!/bin/sh
      exec "#{formula_opt_bin("node@22")}/node" "#{libexec}/bin/atlas-care.js" "$@"
    SH
    chmod 0755, bin/"atlas-care"
  end

  test do
    cli = (bin/"atlas-care").to_s.shellescape
    assert_equal "#{version}\n", shell_output("#{cli} --version")
    assert_match "START HERE", shell_output("#{cli} --help")
  end
end

export function getNewName(oldName, version) {
  const v = version.replace(/^v/, '');

  const mappings = [
    { pattern: /^Fluux\.Messenger_[\d.]+_aarch64\.dmg$/, newName: `Fluux-Messenger_${v}_macOS_arm64.dmg` },
    { pattern: /^Fluux\.Messenger_[\d.]+_x64\.dmg$/, newName: `Fluux-Messenger_${v}_macOS_x64.dmg` },

    // tauri-action v1 embeds the version (Fluux.Messenger_0.17.0_aarch64.app.tar.gz);
    // older versions omitted it (Fluux.Messenger_aarch64.app.tar.gz). Accept both.
    { pattern: /^Fluux\.Messenger_(?:[\d.]+_)?aarch64\.app\.tar\.gz$/, newName: `Fluux-Messenger_${v}_macOS_arm64.app.tar.gz` },
    { pattern: /^Fluux\.Messenger_(?:[\d.]+_)?x64\.app\.tar\.gz$/, newName: `Fluux-Messenger_${v}_macOS_x64.app.tar.gz` },
    { pattern: /^Fluux\.Messenger_(?:[\d.]+_)?aarch64\.app\.tar\.gz\.sig$/, newName: `Fluux-Messenger_${v}_macOS_arm64.app.tar.gz.sig` },
    { pattern: /^Fluux\.Messenger_(?:[\d.]+_)?x64\.app\.tar\.gz\.sig$/, newName: `Fluux-Messenger_${v}_macOS_x64.app.tar.gz.sig` },

    { pattern: /^Fluux\.Messenger_[\d.]+_x64-setup\.exe$/, newName: `Fluux-Messenger_${v}_Windows_x64-setup.exe` },
    { pattern: /^Fluux\.Messenger_[\d.]+_x64-setup\.exe\.sig$/, newName: `Fluux-Messenger_${v}_Windows_x64-setup.exe.sig` },
    { pattern: /^Fluux\.Messenger_[\d.]+_x64_en-US\.msi$/, newName: `Fluux-Messenger_${v}_Windows_x64.msi` },
    { pattern: /^Fluux\.Messenger_[\d.]+_x64_en-US\.msi\.sig$/, newName: `Fluux-Messenger_${v}_Windows_x64.msi.sig` },

    // Linux DEB (version may contain ~ for prerelease, e.g. 0.13.2~beta.1-1_amd64.deb)
    { pattern: /^fluux-messenger_[\d.]+(?:~[\w.]+)?-\d+_amd64.*\.deb$/, newName: `Fluux-Messenger_${v}_Linux_x64.deb` },
    { pattern: /^fluux-messenger_[\d.]+(?:~[\w.]+)?-\d+_arm64.*\.deb$/, newName: `Fluux-Messenger_${v}_Linux_arm64.deb` },

    // Linux RPM (release field may be "1" or "0.1.beta.1" for prereleases)
    { pattern: /^fluux-messenger-[\d.]+-[\d.]+(?:\.[\w.]+)?\.x86_64\.rpm$/, newName: `Fluux-Messenger_${v}_Linux_x64.rpm` },
    { pattern: /^fluux-messenger-[\d.]+-[\d.]+(?:\.[\w.]+)?\.aarch64\.rpm$/, newName: `Fluux-Messenger_${v}_Linux_arm64.rpm` },

    // Linux Tarball (for Arch Linux / AUR)
    { pattern: /^fluux-messenger-[\d.]+-linux-x86_64\.tar\.gz$/, newName: `Fluux-Messenger_${v}_Linux_x64.tar.gz` },
    { pattern: /^fluux-messenger-[\d.]+-linux-aarch64\.tar\.gz$/, newName: `Fluux-Messenger_${v}_Linux_arm64.tar.gz` },

    // Linux Flatpak
    { pattern: /^fluux-messenger-[\d.]+-linux-x86_64\.flatpak$/, newName: `Fluux-Messenger_${v}_Linux_x64.flatpak` },
    { pattern: /^fluux-messenger-[\d.]+-linux-aarch64\.flatpak$/, newName: `Fluux-Messenger_${v}_Linux_arm64.flatpak` },

    { pattern: /^fluux-messenger-[\d.]+(?:-[\w.]+)?-source\.tar\.gz$/, newName: `Fluux-Messenger_${v}_source.tar.gz` },
  ];

  for (const { pattern, newName } of mappings) {
    if (pattern.test(oldName)) {
      return newName;
    }
  }

  return null;
}

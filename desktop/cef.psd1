@{
  SdkDirectory = 'work/cef-stage02/sdk'
  Version = '150.0.25+g326fdac+chromium-150.0.7871.290'
  Header = '0532D612D2493EA70A729EA3A904E9087B491856815D01607D3BD660B67885B1'
  # Встроенные строки Chromium используют стандартную локаль CEF en-US.
  # Словари приложения поставляются отдельно в составе JavaScript.
  LocaleFiles = @('en-US.pak','en-US_FEMININE.pak','en-US_MASCULINE.pak','en-US_NEUTER.pak')
  Binaries = @(
    'chrome_elf.dll','d3dcompiler_47.dll','libcef.dll','libEGL.dll','libGLESv2.dll',
    'v8_context_snapshot.bin','vk_swiftshader_icd.json','vk_swiftshader.dll','vulkan-1.dll'
  )
  Targets = @{
    x64 = @{
      Sdk = 'windows64'
      Platform = 'x64'
      ProjectArch = 'x86_64'
      GoArch = 'amd64'
      Machine = 0x8664
      Extra = @('dxcompiler.dll','dxil.dll')
      Archive = '75D1F7972006CFC7C811119F280DEDB8CDBD61F6094699E78681547A7A81B514'
      Bootstrap = 'D4E812458C057CF7264E131266860CBBBBBB76B6662AB79272A578AD45898DEB'
      Libcef = '29725923363C666DED4755C33CB00BED2F2DB174F2CF085B8B83AD52AA31DD10'
    }
    x86 = @{
      Sdk = 'windows32'
      Platform = 'Win32'
      ProjectArch = 'x86'
      GoArch = '386'
      Machine = 0x014c
      Extra = @()
      Archive = 'BF4FEE4507C1193DA2678360C34918E0BEB982A7A743D49D9C43C18E07B7104A'
      Bootstrap = 'CD01972DA765E648F321475F0AFF7AD5A046C28604C4E483E1AFC5BB90034540'
      Libcef = '0A5B275298E4289AC0FCA181C6FDE545F7FB09C5164F86063A0EC3E139E5B14F'
    }
    arm64 = @{
      Sdk = 'windowsarm64'
      Platform = 'ARM64'
      ProjectArch = 'arm64'
      GoArch = 'arm64'
      Machine = 0xaa64
      Extra = @('dxcompiler.dll','dxil.dll')
      Archive = '2632A129633ADD657C3E07660A94FAF33BDB69FB03CB8C9DA0141212BAC3F564'
      Bootstrap = 'FCDE48A98102CBEC8741A39F1F61B9B827AD0DB37C26EADC4B052F0DA2D82398'
      Libcef = '132B1606EA63F7910412994C23A0780A87889FC569DD28590BD486BD18EE3D3F'
    }
  }
}

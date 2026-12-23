; Setup asks for the language first. It is kept, so an update does not ask again.
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "Software\InFlow"
!define MUI_LANGDLL_REGISTRY_VALUENAME "InstallerLanguage"
!define MUI_LANGDLL_WINDOWTITLE "InFlow"
!define MUI_LANGDLL_INFO "설치와 InFlow의 언어를 고르세요.$\r$\nChoose the language for setup and InFlow."

; The app reads this once, at its very first start (src/main/language.ts).
!macro customInstall
  FileOpen $R9 "$INSTDIR\resources\first-language" w
  ${If} $LANGUAGE == 1042
    FileWrite $R9 "ko"
  ${Else}
    FileWrite $R9 "en"
  ${EndIf}
  FileClose $R9
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    DeleteRegValue HKCU "Software\InFlow" "InstallerLanguage"
    DeleteRegKey /ifempty HKCU "Software\InFlow"
  ${EndIf}
!macroend

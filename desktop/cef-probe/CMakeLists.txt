cmake_minimum_required(VERSION 3.21)
project(DoDCefProbe LANGUAGES C CXX)

list(APPEND CMAKE_MODULE_PATH "${CEF_ROOT}/cmake")
set(USE_SANDBOX ON CACHE BOOL "Use official Windows bootstrap" FORCE)
# Адаптер окон использует Win32 напрямую. Библиотека ATL ему не нужна.
set(USE_ATL OFF CACHE BOOL "Использовать ATL" FORCE)
find_package(CEF REQUIRED)
add_subdirectory("${CEF_LIBCEF_DLL_WRAPPER_PATH}" libcef_dll_wrapper)
ADD_LOGICAL_TARGET(cef_binary "${CEF_LIB_DEBUG}" "${CEF_LIB_RELEASE}")

add_library(DodCef SHARED client.cc)
# Общий список Chromium включает десятки DLL, которых адаптер не импортирует.
# Сохраняем отложенную загрузку CEF и Win32 UI только для этой цели.
list(REMOVE_ITEM CEF_SHARED_LINKER_FLAGS ${CEF_DELAYLOAD_FLAGS})
list(APPEND CEF_SHARED_LINKER_FLAGS /DELAYLOAD:libcef.dll /DELAYLOAD:user32.dll)
if(PROJECT_ARCH STREQUAL "arm64")
  list(APPEND CEF_SHARED_LINKER_FLAGS /DELAYLOAD:api-ms-win-core-synch-l1-2-0.dll)
endif()
SET_LIBRARY_TARGET_PROPERTIES(DodCef)
target_compile_features(DodCef PRIVATE cxx_std_20)
option(DOD_CEF_CANDIDATE "Build the packaged adapter without probe modes" OFF)
if(DOD_CEF_CANDIDATE)
  target_compile_definitions(DodCef PRIVATE DOD_CEF_CANDIDATE=1)
  # MSVC встраивает абсолютные пути __FILE__ в диагностику обёртки CEF и адаптера.
  if(MSVC)
    file(TO_NATIVE_PATH "${CEF_ROOT}" sdk_path)
    file(TO_NATIVE_PATH "${CMAKE_CURRENT_SOURCE_DIR}" adapter_path)
    foreach(target IN ITEMS libcef_dll_wrapper DodCef)
      target_compile_options(${target} PRIVATE /experimental:deterministic
        "/pathmap:${sdk_path}=cef" "/pathmap:${adapter_path}=adapter")
    endforeach()
  endif()
endif()
target_link_libraries(DodCef PRIVATE cef_binary libcef_dll_wrapper ${CEF_STANDARD_LIBS})

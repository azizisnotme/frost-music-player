// swift-tools-version:5.3
import PackageDescription

let package = Package(
  name: "tauri-plugin-frost-player",
  platforms: [
    .macOS(.v10_13),
    .iOS(.v14),
  ],
  products: [
    .library(
      name: "tauri-plugin-frost-player",
      type: .static,
      targets: ["tauri-plugin-frost-player"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-frost-player",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources")
  ]
)

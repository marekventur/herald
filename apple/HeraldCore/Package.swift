// swift-tools-version:6.0
// HeraldCore: the part of the iOS app shared by the app and its Notification
// Service Extension (crypto, models, setup link). Builds and tests on Linux
// with swift-crypto, which has CryptoKit's API (on Apple platforms its
// `Crypto` module is CryptoKit itself).

import PackageDescription

let package = Package(
    name: "HeraldCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "HeraldCore", targets: ["HeraldCore"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-crypto.git", "3.0.0" ..< "5.0.0"),
    ],
    targets: [
        .target(
            name: "HeraldCore",
            dependencies: [.product(name: "Crypto", package: "swift-crypto")]
        ),
        .testTarget(
            name: "HeraldCoreTests",
            dependencies: ["HeraldCore"],
            exclude: ["vectors.json", "widget-vectors.json"]
        ),
    ]
)

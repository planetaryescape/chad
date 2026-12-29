{
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
  };

  outputs = {nixpkgs, ...}: let
    forAllSystems = function:
      nixpkgs.lib.genAttrs nixpkgs.lib.systems.flakeExposed
      (system: function nixpkgs.legacyPackages.${system});
  in {
    formatter = forAllSystems (pkgs: pkgs.alejandra);
    devShells = forAllSystems (pkgs: let
      release =
        {
          x86_64-linux = {
            archive = "bun-linux-x64-baseline.zip";
            hash = "sha256-3LI6GKHC//EtV7zvaW27tC62f94p9DgW7LWVRZokxGM=";
          };
          aarch64-linux = {
            archive = "bun-linux-aarch64.zip";
            hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
          };
          x86_64-darwin = {
            archive = "bun-darwin-x64-baseline.zip";
            hash = "sha256-+wEhc5p+gOdRG2v+TSEWQitIuhigE6yt7wxCU0jpWJE=";
          };
          aarch64-darwin = {
            archive = "bun-darwin-aarch64.zip";
            hash = "sha256-tda8LhPK8U5XyJZh6J79Bz/xYWW0G/5DiCYWQQYJzRA=";
          };
        }.${
          pkgs.stdenv.hostPlatform.system
        };
      pinnedBun = pkgs.bun.overrideAttrs (_: {
        version = "1.4.5";
        src = pkgs.fetchurl {
          url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/${release.archive}";
          inherit (release) hash;
        };
      });
    in {
      default = pkgs.mkShell {
        packages = with pkgs; [
          git
          pinnedBun
          nodejs_26
          # `script`, which gives a scenario's command a terminal.
          util-linux
          # The phone sign-in code from cloud/scripts/provision-phone-client.ts.
          qrencode
        ];
      };
    });
  };
}

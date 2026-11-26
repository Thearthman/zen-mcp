{
  description = "Local MCP server for Zen Browser tabs, Spaces, and native tab groups";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { self, nixpkgs, home-manager }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = function:
        nixpkgs.lib.genAttrs systems (
          system: function nixpkgs.legacyPackages.${system}
        );
      zenMcpFor =
        pkgs:
        pkgs.buildNpmPackage {
          pname = "zen-mcp";
          version = "0.1.0";
          src = ./.;
          npmDepsHash = "sha256-XJs5QkwLSUKeRTWq6Ud2BqEyB1pA75+pnzyx26DwgCE=";

          nativeBuildInputs = [ pkgs.makeWrapper ];

          dontNpmBuild = true;
          buildPhase = ''
            runHook preBuild
            npm run build
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            npm prune --omit=dev --ignore-scripts
            mkdir -p $out/lib/zen-mcp $out/bin
            cp -r dist node_modules package.json LICENSE README.md $out/lib/zen-mcp/
            mkdir -p $out/lib/zen-mcp/bridge
            cp bridge/zen-mcp-bridge.xpi $out/lib/zen-mcp/bridge/

            makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/zen-mcp \
              --add-flags "$out/lib/zen-mcp/dist/cli.js"
            makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/zen-mcp-setup \
              --add-flags "$out/lib/zen-mcp/dist/setup-cli.js"
            makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/zen-mcp-doctor \
              --add-flags "$out/lib/zen-mcp/dist/doctor-cli.js"

            runHook postInstall
          '';

          meta = {
            description = "Local MCP server for Zen Browser";
            license = pkgs.lib.licenses.mit;
            mainProgram = "zen-mcp";
          };
        };
    in
    {
      packages = forAllSystems (pkgs: {
        default = zenMcpFor pkgs;
      });

      apps = forAllSystems (
        pkgs:
        let
          package = zenMcpFor pkgs;
        in
        {
          default = {
            type = "app";
            program = "${package}/bin/zen-mcp";
            meta.description = "Start the zen-mcp stdio MCP server";
          };
          setup = {
            type = "app";
            program = "${package}/bin/zen-mcp-setup";
            meta.description = "Install or uninstall the profile-local Zen bridge";
          };
          doctor = {
            type = "app";
            program = "${package}/bin/zen-mcp-doctor";
            meta.description = "Diagnose the zen-mcp installation and live bridge";
          };
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_22
            pkgs.prefetch-npm-deps
          ];
        };
      });

      homeManagerModules.default = import ./nix/home-manager.nix { inherit zenMcpFor; };

      checks = forAllSystems (
        pkgs:
        let
          home = home-manager.lib.homeManagerConfiguration {
            inherit pkgs;
            modules = [
              self.homeManagerModules.default
              {
                home.username = "zen-mcp-check";
                home.homeDirectory = "/home/zen-mcp-check";
                home.stateVersion = "25.05";
                programs.zen-mcp.enable = true;
              }
            ];
          };
        in
        {
          default = (zenMcpFor pkgs).overrideAttrs (_previous: {
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              npm run typecheck
              npm run lint
              npm test
              runHook postCheck
            '';
          });
          home-manager-module = home.activationPackage;
        }
      );
    };
}

{ zenMcpFor }:
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.zen-mcp;
in
{
  options.programs.zen-mcp = {
    enable = lib.mkEnableOption "the zen-mcp stdio MCP server";

    package = lib.mkOption {
      type = lib.types.package;
      default = zenMcpFor pkgs;
      defaultText = lib.literalExpression "zen-mcp.packages.\${system}.default";
      description = "The zen-mcp package to install.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];
  };
}

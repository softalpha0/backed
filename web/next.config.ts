import path from "node:path";

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Stop `next dev` from writing an AGENTS.md into web/: the repo keeps one
  // set of agent instructions at its root.
  agentRules: false,
  experimental: { agentUpgrade: false, externalDir: true },
  // The Launch tab imports the transaction builders in ../off-chain/src. Their
  // packages resolve from web/node_modules, and their `.js` imports are `.ts`.
  webpack: (config) => {
    config.resolve.modules = [path.join(__dirname, "node_modules"), "node_modules"];
    config.resolve.extensionAlias = { ".js": [".ts", ".js"] };
    config.experiments = { ...config.experiments, asyncWebAssembly: true, layers: true };
    return config;
  },
};

export default nextConfig;

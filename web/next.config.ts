import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Stop `next dev` from writing an AGENTS.md into web/: the repo keeps one
  // set of agent instructions at its root.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;

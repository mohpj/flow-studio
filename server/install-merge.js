#!/usr/bin/env node
'use strict';
/*
 * Helper for install.bat / uninstall.bat.
 *
 * Usage:
 *   node install-merge.js <mcp_config.json path> <absolute path to mcp-server.js>
 *       -> backs the config up to <path>.bak (if it exists), then merges the
 *          "flow-studio" entry into mcpServers without touching other entries.
 *   node install-merge.js <mcp_config.json path> --remove
 *       -> backs up, then removes the "flow-studio" entry.
 *
 * Antigravity's mcp_config.json format:
 *   { "mcpServers": { "<name>": { "command": "...", "args": ["..."] } } }
 */

const fs = require('fs');
const path = require('path');

function main() {
  const [, , configPath, serverPathOrFlag] = process.argv;
  if (!configPath || !serverPathOrFlag) {
    console.error('usage: node install-merge.js <mcp_config.json> <mcp-server.js | --remove>');
    process.exit(2);
  }

  let data = {};
  if (fs.existsSync(configPath)) {
    // Always back up before touching the user's config.
    fs.copyFileSync(configPath, configPath + '.bak');
    try {
      data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      console.error('Existing mcp_config.json is not valid JSON (' + e.message + '). It was backed up to ' + configPath + '.bak and a fresh file will be written.');
      data = {};
    }
  }
  if (!data || typeof data !== 'object') data = {};
  if (!data.mcpServers || typeof data.mcpServers !== 'object') data.mcpServers = {};

  if (serverPathOrFlag === '--remove') {
    delete data.mcpServers['flow-studio'];
    console.log('Removed the "flow-studio" entry from ' + configPath);
  } else {
    data.mcpServers['flow-studio'] = {
      command: 'node',
      args: [serverPathOrFlag],
    };
    console.log('Registered MCP server "flow-studio" -> ' + serverPathOrFlag);
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf8');
}

main();

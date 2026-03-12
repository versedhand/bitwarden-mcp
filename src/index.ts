#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { bwJson, bwCommand, bwSync } from './bw.js';

const server = new McpServer({
  name: 'bitwarden',
  version: '1.0.0',
});

// Type constants from BW CLI
const TYPE_NAMES: Record<number, string> = {
  1: 'login',
  2: 'secure-note',
  3: 'card',
  4: 'identity',
};

interface BwItem {
  id: string;
  organizationId?: string;
  name: string;
  type: number;
  notes?: string;
  favorite: boolean;
  fields?: Array<{ name: string; value: string; type: number }>;
  login?: {
    uris?: Array<{ uri: string }>;
    username?: string;
    password?: string;
    totp?: string;
  };
  card?: {
    cardholderName?: string;
    brand?: string;
    number?: string;
    expMonth?: string;
    expYear?: string;
    code?: string;
  };
  identity?: Record<string, string>;
  collectionIds?: string[];
  revisionDate?: string;
}

interface BwFolder {
  id: string;
  name: string;
}

function formatItem(item: BwItem, showSecrets: boolean): string {
  const lines: string[] = [];
  const typeName = TYPE_NAMES[item.type] || `type-${item.type}`;
  lines.push(`**${item.name}** [${typeName}] ${item.favorite ? '★' : ''}`);
  lines.push(`ID: ${item.id}`);

  if (item.login) {
    if (item.login.uris?.length) {
      lines.push(`URL: ${item.login.uris.map(u => u.uri).join(', ')}`);
    }
    if (item.login.username) lines.push(`Username: ${item.login.username}`);
    if (showSecrets) {
      if (item.login.password) lines.push(`Password: ${item.login.password}`);
      if (item.login.totp) lines.push(`TOTP: ${item.login.totp}`);
    } else {
      if (item.login.password) lines.push(`Password: ••••••••`);
      if (item.login.totp) lines.push(`TOTP: (set)`);
    }
  }

  if (item.card) {
    if (item.card.brand) lines.push(`Card: ${item.card.brand}`);
    if (item.card.cardholderName) lines.push(`Cardholder: ${item.card.cardholderName}`);
    if (showSecrets) {
      if (item.card.number) lines.push(`Number: ${item.card.number}`);
      if (item.card.code) lines.push(`CVV: ${item.card.code}`);
    } else {
      if (item.card.number) lines.push(`Number: ••••${item.card.number.slice(-4)}`);
    }
    if (item.card.expMonth && item.card.expYear) {
      lines.push(`Expires: ${item.card.expMonth}/${item.card.expYear}`);
    }
  }

  if (item.fields?.length) {
    for (const f of item.fields) {
      const val = showSecrets || f.type !== 1 ? f.value : '••••••••';
      lines.push(`${f.name}: ${val}`);
    }
  }

  if (item.notes) {
    lines.push(`Notes: ${showSecrets ? item.notes : '(has notes)'}`);
  }

  return lines.join('\n');
}

function formatItemCompact(item: BwItem): string {
  const typeName = TYPE_NAMES[item.type] || `type-${item.type}`;
  const uri = item.login?.uris?.[0]?.uri || '';
  const user = item.login?.username || '';
  const parts = [`${item.name} [${typeName}]`];
  if (uri) parts.push(uri);
  if (user) parts.push(user);
  return parts.join(' | ');
}

// --- status ---
server.tool(
  'status',
  'Check Bitwarden vault status (logged in, locked/unlocked, last sync).',
  {},
  async () => {
    try {
      const status = await bwJson('status');
      return {
        content: [{
          type: 'text',
          text: `Status: ${status.status}\nServer: ${status.serverUrl}\nEmail: ${status.userEmail}\nLast Sync: ${status.lastSync || 'never'}`,
        }],
      };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- sync ---
server.tool(
  'sync',
  'Sync vault with Bitwarden server. Run this after making changes in the web vault.',
  {},
  async () => {
    try {
      await bwSync();
      return { content: [{ type: 'text', text: 'Vault synced.' }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- list ---
server.tool(
  'list',
  'List vault items. Returns compact format (name, type, URL, username). Use `get` for full details.',
  {
    search: z.string().optional().describe('Search term to filter items'),
    type: z.enum(['login', 'secure-note', 'card', 'identity']).optional().describe('Filter by item type'),
    folder_id: z.string().optional().describe('Filter by folder ID (use list_folders to find IDs)'),
    collection_id: z.string().optional().describe('Filter by collection ID'),
    organization_id: z.string().optional().describe('Filter by organization ID'),
  },
  async ({ search, type, folder_id, collection_id, organization_id }) => {
    try {
      const args: string[] = ['items'];
      if (search) args.push('--search', search);
      if (folder_id) args.push('--folderid', folder_id);
      if (collection_id) args.push('--collectionid', collection_id);
      if (organization_id) args.push('--organizationid', organization_id);

      let items: BwItem[] = await bwJson('list', args);

      // Client-side type filter (bw CLI doesn't have --type for list)
      if (type) {
        const typeNum = Object.entries(TYPE_NAMES).find(([, v]) => v === type)?.[0];
        if (typeNum) items = items.filter(i => i.type === Number(typeNum));
      }

      if (items.length === 0) {
        return { content: [{ type: 'text', text: 'No items found.' }] };
      }

      const lines = items.map(formatItemCompact);
      return { content: [{ type: 'text', text: `${items.length} items:\n\n${lines.join('\n')}` }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- get ---
server.tool(
  'get',
  'Get full details for a vault item by ID or exact name. Includes passwords and secrets.',
  {
    id: z.string().optional().describe('Item ID (UUID)'),
    name: z.string().optional().describe('Exact item name (if ID not known)'),
  },
  async ({ id, name }) => {
    try {
      if (!id && !name) {
        return { content: [{ type: 'text', text: 'Provide either id or name.' }], isError: true };
      }

      let item: BwItem;
      if (id) {
        item = await bwJson('get', ['item', id]);
      } else {
        // Search by name
        const items: BwItem[] = await bwJson('list', ['items', '--search', name!]);
        const exact = items.find(i => i.name.toLowerCase() === name!.toLowerCase());
        if (!exact) {
          if (items.length === 0) {
            return { content: [{ type: 'text', text: `No items matching "${name}".` }] };
          }
          const suggestions = items.slice(0, 5).map(formatItemCompact).join('\n');
          return { content: [{ type: 'text', text: `No exact match for "${name}". Similar:\n\n${suggestions}` }] };
        }
        item = await bwJson('get', ['item', exact.id]);
      }

      return { content: [{ type: 'text', text: formatItem(item, true) }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- generate ---
server.tool(
  'generate',
  'Generate a password or passphrase.',
  {
    length: z.number().optional().default(20).describe('Password length'),
    uppercase: z.boolean().optional().default(true),
    lowercase: z.boolean().optional().default(true),
    number: z.boolean().optional().default(true),
    special: z.boolean().optional().default(true),
    passphrase: z.boolean().optional().default(false).describe('Generate passphrase instead of password'),
    words: z.number().optional().default(4).describe('Number of words (passphrase only)'),
    separator: z.string().optional().default('-').describe('Word separator (passphrase only)'),
  },
  async ({ length, uppercase, lowercase, number, special, passphrase, words, separator }) => {
    try {
      const args: string[] = [];
      if (passphrase) {
        args.push('--passphrase', '--words', String(words), '--separator', separator!);
      } else {
        args.push('--length', String(length));
        if (uppercase) args.push('--uppercase');
        if (lowercase) args.push('--lowercase');
        if (number) args.push('--number');
        if (special) args.push('--special');
      }

      const password = await bwCommand('generate', args);
      return { content: [{ type: 'text', text: password }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- create_item ---
server.tool(
  'create_item',
  'Create a new vault item (login, secure note, card, or identity).',
  {
    name: z.string().describe('Item name'),
    type: z.enum(['login', 'secure-note', 'card', 'identity']).default('login'),
    username: z.string().optional().describe('Username (login type)'),
    password: z.string().optional().describe('Password (login type)'),
    uri: z.string().optional().describe('URL (login type)'),
    totp: z.string().optional().describe('TOTP secret (login type)'),
    notes: z.string().optional().describe('Notes'),
    folder_id: z.string().optional().describe('Folder ID'),
    fields: z.array(z.object({
      name: z.string(),
      value: z.string(),
      type: z.enum(['text', 'hidden', 'boolean']).default('text'),
    })).optional().describe('Custom fields'),
  },
  async ({ name, type, username, password, uri, totp, notes, folder_id, fields }) => {
    try {
      const typeNum = Object.entries(TYPE_NAMES).find(([, v]) => v === type)?.[0] || '1';

      const item: any = {
        type: Number(typeNum),
        name,
        notes: notes || null,
        folderId: folder_id || null,
        fields: fields?.map(f => ({
          name: f.name,
          value: f.value,
          type: f.type === 'hidden' ? 1 : f.type === 'boolean' ? 2 : 0,
        })) || [],
      };

      if (type === 'login') {
        item.login = {
          uris: uri ? [{ uri }] : [],
          username: username || null,
          password: password || null,
          totp: totp || null,
        };
      } else if (type === 'secure-note') {
        item.secureNote = { type: 0 };
      }

      // bw create item expects base64-encoded JSON on stdin... but we closed stdin.
      // Use the encode + pipe approach
      const encoded = Buffer.from(JSON.stringify(item)).toString('base64');
      const result = await bwCommand('create', ['item', encoded]);

      let created: BwItem;
      try {
        created = JSON.parse(result);
      } catch {
        return { content: [{ type: 'text', text: `Created item (raw): ${result}` }] };
      }

      return { content: [{ type: 'text', text: `Created: ${formatItem(created, false)}` }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- edit_item ---
server.tool(
  'edit_item',
  'Edit an existing vault item. Fetches current item, merges your changes, and saves.',
  {
    id: z.string().describe('Item ID (UUID)'),
    name: z.string().optional().describe('New name'),
    username: z.string().optional().describe('New username'),
    password: z.string().optional().describe('New password'),
    uri: z.string().optional().describe('New URL'),
    totp: z.string().optional().describe('New TOTP secret'),
    notes: z.string().optional().describe('New notes'),
    folder_id: z.string().optional().describe('Move to folder'),
  },
  async ({ id, name, username, password, uri, totp, notes, folder_id }) => {
    try {
      // Get current item
      const item: BwItem & Record<string, any> = await bwJson('get', ['item', id]);

      // Merge changes
      if (name !== undefined) item.name = name;
      if (notes !== undefined) item.notes = notes;
      if (folder_id !== undefined) item.folderId = folder_id;

      if (item.login) {
        if (username !== undefined) item.login.username = username;
        if (password !== undefined) item.login.password = password;
        if (totp !== undefined) item.login.totp = totp;
        if (uri !== undefined) {
          item.login.uris = [{ uri }];
        }
      }

      const encoded = Buffer.from(JSON.stringify(item)).toString('base64');
      const result = await bwCommand('edit', ['item', id, encoded]);

      let updated: BwItem;
      try {
        updated = JSON.parse(result);
      } catch {
        return { content: [{ type: 'text', text: `Updated (raw): ${result}` }] };
      }

      return { content: [{ type: 'text', text: `Updated: ${formatItem(updated, false)}` }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- delete ---
server.tool(
  'delete',
  'Delete a vault item by ID. Moves to trash (soft delete).',
  {
    id: z.string().describe('Item ID (UUID)'),
  },
  async ({ id }) => {
    try {
      await bwCommand('delete', ['item', id]);
      return { content: [{ type: 'text', text: `Deleted item ${id}` }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- list_folders ---
server.tool(
  'list_folders',
  'List all folders in the vault.',
  {},
  async () => {
    try {
      const folders: BwFolder[] = await bwJson('list', ['folders']);
      if (folders.length === 0) {
        return { content: [{ type: 'text', text: 'No folders.' }] };
      }
      const lines = folders.map(f => `${f.name} (${f.id})`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- create_folder ---
server.tool(
  'create_folder',
  'Create a new folder in the vault.',
  {
    name: z.string().describe('Folder name'),
  },
  async ({ name }) => {
    try {
      const encoded = Buffer.from(JSON.stringify({ name })).toString('base64');
      const result = await bwCommand('create', ['folder', encoded]);
      let folder: BwFolder;
      try {
        folder = JSON.parse(result);
      } catch {
        return { content: [{ type: 'text', text: `Created folder (raw): ${result}` }] };
      }
      return { content: [{ type: 'text', text: `Created folder: ${folder.name} (${folder.id})` }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- lock ---
server.tool(
  'lock',
  'Lock the vault. Clears the session token.',
  {},
  async () => {
    try {
      await bwCommand('lock');
      return { content: [{ type: 'text', text: 'Vault locked.' }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- Organization tools ---

// --- list_org_collections ---
server.tool(
  'list_org_collections',
  'List collections in an organization.',
  {
    organization_id: z.string().describe('Organization ID'),
  },
  async ({ organization_id }) => {
    try {
      const collections = await bwJson('list', ['org-collections', '--organizationid', organization_id]);
      if (collections.length === 0) {
        return { content: [{ type: 'text', text: 'No collections.' }] };
      }
      const lines = collections.map((c: any) => `${c.name} (${c.id})`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err: any) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  },
);

// --- Main ---
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[INFO][bitwarden-mcp] Server started');
}

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

main().catch((err) => {
  console.error('[ERROR][bitwarden-mcp] Fatal:', err);
  process.exit(1);
});

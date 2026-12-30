import { describe, expect, it } from 'bun:test'
import {
  NEOFORGE_DEFAULT_VERSION,
  buildFolderTree,
  buildNeoForgeVersionOptions,
  collectFolderPaths,
  detectTargetPath,
  flattenVisibleTree,
  resolveTrackingStatus,
  validatePackPath,
} from '../src/modpackTree'

const sampleFiles = [
  { id: '1', path: 'shaderpacks/Complementary.zip', filename: 'Complementary.zip', size: 1000, updatedAt: '2026-01-01T00:00:00Z' },
  { id: '2', path: 'config/create/client.toml', filename: 'client.toml', size: 200, updatedAt: '2026-01-03T00:00:00Z' },
  { id: '3', path: 'config/archive.toml', filename: 'archive.toml', size: 50, updatedAt: '2026-01-02T00:00:00Z' },
  { id: '4', path: 'kubejs/server_scripts/recipes.js', filename: 'recipes.js', size: 400, updatedAt: '2026-01-04T00:00:00Z' },
  { id: '5', path: 'tacz/default_gun/pack.json', filename: 'pack.json', size: 300, updatedAt: '2026-01-05T00:00:00Z' },
]

describe('modpackTree', () => {
  it('builds hierarchical folders in canonical order with recursive counts and sizes', () => {
    const tree = buildFolderTree(sampleFiles)
    expect(tree.map(node => node.name)).toEqual(['config', 'kubejs', 'tacz', 'shaderpacks'])

    const config = tree[0]!
    expect(config.fileCount).toBe(2)
    expect(config.totalSize).toBe(250)
    expect(config.folders.map(node => node.path)).toEqual(['config/create'])
    expect(config.files.map(file => file.filename)).toEqual(['archive.toml'])

    const allDepth0 = collectFolderPaths(tree, 0)
    expect(allDepth0).toEqual(['config', 'kubejs', 'tacz', 'shaderpacks'])

    const collapsedRows = flattenVisibleTree(tree, new Set(['config']))
    expect(collapsedRows.map(row => row.key)).toEqual([
      'folder:config',
      'folder:config/create',
      'file:3',
      'folder:kubejs',
      'folder:tacz',
      'folder:shaderpacks',
    ])

    // Root folders have depth 0 and no branch guides
    expect(collapsedRows[0]).toMatchObject({ depth: 0, guides: [] })
    // config/create is followed by sibling file config/archive.toml, so isLast is false
    expect(collapsedRows[1]).toMatchObject({ depth: 1, guides: [], isLast: false })
    // config/archive.toml is the last entry inside config
    expect(collapsedRows[2]).toMatchObject({ depth: 1, guides: [], isLast: true })

    // Expanding config/create adds ancestor continuation guide for its child file
    const deepRows = flattenVisibleTree(tree, new Set(['config', 'config/create']))
    const clientRow = deepRows.find(row => row.key === 'file:2')
    expect(clientRow).toMatchObject({ depth: 2, guides: [true], isLast: true })

    // Scoped flattening under config/create keeps depth relative to baseDepth
    const scopedRows = flattenVisibleTree([config.folders[0]!], new Set(['config/create']), { baseDepth: 1 })
    expect(scopedRows.map(row => ({ key: row.key, depth: row.depth, guides: row.guides, isLast: row.isLast }))).toEqual([
      { key: 'folder:config/create', depth: 0, guides: [], isLast: true },
      { key: 'file:2', depth: 1, guides: [], isLast: true },
    ])

    // Default collapsed state shows only canonical root folders (no config files as siblings)
    const rootsOnly = flattenVisibleTree(tree, new Set())
    expect(rootsOnly.map(row => row.key)).toEqual([
      'folder:config',
      'folder:kubejs',
      'folder:tacz',
      'folder:shaderpacks',
    ])

    const expandedSearch = flattenVisibleTree(tree, new Set(), { forceExpandAll: true })
    expect(expandedSearch.some(row => row.key === 'file:2')).toBe(true)
    expect(expandedSearch.some(row => row.key === 'file:4')).toBe(true)
  })

  it('keeps backslash config paths nested under config and preserves other canonical roots', () => {
    const mixed = [
      { id: 'c1', path: 'config\\sodium-options.json', filename: 'sodium-options.json', size: 10, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'c2', path: 'config\\jei\\jei-client.ini', filename: 'jei-client.ini', size: 20, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'd1', path: 'defaultconfigs/forge-server.toml', filename: 'forge-server.toml', size: 30, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'r1', path: 'resourcepacks/Faithful.zip', filename: 'Faithful.zip', size: 40, updatedAt: '2026-01-01T00:00:00Z' },
    ]
    const tree = buildFolderTree(mixed)
    expect(tree.map(node => node.name)).toEqual(['config', 'defaultconfigs', 'resourcepacks'])
    expect(tree[0]!.fileCount).toBe(2)
    expect(tree[0]!.folders.map(node => node.path)).toEqual(['config/jei'])
    expect(tree[0]!.files.map(file => file.filename)).toEqual(['sodium-options.json'])
  })

  it('preserves hierarchical paths for resource, config, kubejs, and tacz uploads', () => {
    expect(detectTargetPath({ name: 'client.toml', webkitRelativePath: 'config/create/client.toml' })).toBe('config/create/client.toml')
    expect(detectTargetPath({ name: 'recipes.js', webkitRelativePath: 'kubejs/server_scripts/recipes.js' })).toBe('kubejs/server_scripts/recipes.js')
    expect(detectTargetPath({ name: 'a.toml', webkitRelativePath: 'picked/sub/a.toml' }, { currentFolder: 'config/mymod' })).toBe('config/mymod/sub/a.toml')
    expect(detectTargetPath({ name: 'pack.zip' }, { currentFolder: 'shaderpacks' })).toBe('shaderpacks/pack.zip')
    expect(detectTargetPath({ name: 'mod.jar' }, { currentFolder: 'config' })).toBe('mods/mod.jar')

    expect(validatePackPath('config/create/client.toml').valid).toBe(true)
    expect(validatePackPath('kubejs/server_scripts/recipes.js').valid).toBe(true)
    expect(validatePackPath('tacz/guns/ak.json').valid).toBe(true)
    expect(validatePackPath('resourcepacks/pack.zip').valid).toBe(true)
    expect(validatePackPath('resourcepacks/nested/pack.zip').valid).toBe(false)
    expect(validatePackPath('config/../secrets.toml').valid).toBe(false)
    expect(validatePackPath('mods/nested/bad.jar').valid).toBe(false)
  })

  it('resolves tracking status labels without ё or em dash', () => {
    expect(resolveTrackingStatus({ source: 'modrinth', projectId: 'abc', versionId: 'v1' }).label).toBe('Распознан · Modrinth')
    expect(resolveTrackingStatus({
      source: 'upload',
      platformMatch: { provider: 'curseforge', projectId: '1234', versionId: '5678', verified: true },
    }).label).toBe('Распознан · CurseForge')
    expect(resolveTrackingStatus({
      source: 'upload',
      platformMatch: { provider: 'modrinth', projectId: 'abc', verified: false },
    }).label).toBe('Проверить · Modrinth')
    expect(resolveTrackingStatus({ source: 'upload' }).label).toBe('Не распознан')
    expect(resolveTrackingStatus({ source: 'upload', trackingStatus: 'ambiguous' }).label).toBe('Нужен выбор')
    expect(resolveTrackingStatus({ source: 'upload', trackingStatus: 'unmatched' }).label).toBe('Не найден')
  })

  it('builds unique NeoForge version options starting with default 21.1.268', () => {
    expect(buildNeoForgeVersionOptions(undefined, ['21.1.270', '21.1.268'])).toEqual([
      NEOFORGE_DEFAULT_VERSION,
      '21.1.270',
    ])
    expect(buildNeoForgeVersionOptions('21.1.272', ['21.1.270'])).toEqual([
      NEOFORGE_DEFAULT_VERSION,
      '21.1.270',
      '21.1.272',
    ])
  })
})

import { describe, expect, it } from 'bun:test'
import { isEditorContentPath } from '../src/api'
import {
  buildBreadcrumbs,
  evaluateFileEligibility,
  fileFormatLabel,
  filterPickerItems,
  isValidDriveContentUrl,
  normalizeCommonDrive,
  normalizePersonalDrive,
  type DrivePickerAccept,
} from '../src/drivePicker'

const personal = normalizePersonalDrive({
  folders: [
    { id: 'f-root', name: 'Проекты', parentId: null, ownerId: 'u1', ownerName: 'Steve', createdAt: '2026-01-01T00:00:00Z', access: 'owner', starred: true },
    { id: 'f-sub', name: 'Скриншоты', parentId: 'f-root', ownerId: 'u1', ownerName: 'Steve', createdAt: '2026-01-02T00:00:00Z', access: 'owner' },
    { id: 'f-shared', name: 'Общая папка', parentId: null, ownerId: 'u2', ownerName: 'Alex', createdAt: '2026-01-03T00:00:00Z', access: 'viewer' },
    { id: 'f-trash', name: 'Удаленная', parentId: null, ownerId: 'u1', ownerName: 'Steve', createdAt: '2026-01-04T00:00:00Z', access: 'owner', trashedAt: '2026-01-05T00:00:00Z' },
  ],
  files: [
    { id: 'img-ok', name: 'banner.png', size: 1024, mime: 'image/png', createdAt: '2026-01-06T00:00:00Z', url: '/api/content/img-ok', shareUrl: null, ownerId: 'u1', ownerName: 'Steve', parentId: 'f-sub', access: 'owner', starred: true },
    { id: 'img-big', name: 'huge.webp', size: 25 * 1024 * 1024, mime: 'image/webp', createdAt: '2026-01-07T00:00:00Z', url: '/api/content/img-big', shareUrl: null, ownerId: 'u1', ownerName: 'Steve', parentId: null, access: 'owner' },
    { id: 'vid-1', name: 'clip.mp4', size: 4096, mime: 'video/mp4', createdAt: '2026-01-08T00:00:00Z', url: '/api/content/vid-1', shareUrl: 'https://example.org/f/abc/clip.mp4', ownerId: 'u1', ownerName: 'Steve', parentId: null, access: 'owner' },
    { id: 'shared-img', name: 'map.jpg', size: 2048, mime: 'image/jpeg', createdAt: '2026-01-09T00:00:00Z', url: '/api/content/shared-img', shareUrl: null, ownerId: 'u2', ownerName: 'Alex', parentId: 'f-shared', access: 'viewer' },
    { id: 'trash-img', name: 'gone.png', size: 512, mime: 'image/png', createdAt: '2026-01-09T00:00:00Z', url: '/api/content/trash-img', shareUrl: null, ownerId: 'u1', ownerName: 'Steve', parentId: null, access: 'owner', trashedAt: '2026-01-10T00:00:00Z' },
  ],
})

const common = normalizeCommonDrive({
  files: [
    { id: 'common-1', name: 'spawn.webp', size: 2048, mime: 'image/webp', createdAt: '2026-01-10T00:00:00Z', url: '/api/shared-drive/files/common-1', shareUrl: null, ownerId: 'u2', ownerName: 'Alex' },
    { id: 'common-2', name: 'theme.mp3', size: 8192, mime: 'audio/mpeg', createdAt: '2026-01-11T00:00:00Z', url: '/api/shared-drive/files/common-2', shareUrl: null, ownerId: 'u3', ownerName: 'Notch' },
  ],
})

const chatAccept: DrivePickerAccept = {
  mimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  maxBytes: 20 * 1024 * 1024,
}

describe('drive picker URL validation', () => {
  it('allows only exact personal content and shared-drive file paths', () => {
    expect(isEditorContentPath('/api/content/file-123')).toBe(true)
    expect(isEditorContentPath('/api/shared-drive/files/shared-456')).toBe(true)
    expect(isEditorContentPath('/api/content/a/b')).toBe(false)
    expect(isEditorContentPath('/api/shared-drive/files/a/delete')).toBe(false)
    expect(isEditorContentPath('/api/admin/files/1')).toBe(false)

    expect(isValidDriveContentUrl('/api/content/img-ok')).toBe(true)
    expect(isValidDriveContentUrl('/api/shared-drive/files/common-1')).toBe(true)
    expect(isValidDriveContentUrl('/api/content/img-ok?x=1')).toBe(false)
    expect(isValidDriveContentUrl('/api/files/img-ok/share')).toBe(false)
    expect(isValidDriveContentUrl('https://outside.example/api/content/img-ok')).toBe(false)
  })
})

describe('drive picker normalization, scopes, and breadcrumbs', () => {
  it('excludes trashed entries and builds folder breadcrumbs', () => {
    expect(personal.some(i => i.id === 'f-trash' || i.id === 'trash-img')).toBe(false)
    expect(buildBreadcrumbs(personal, 'f-sub').map(c => c.name)).toEqual(['Проекты', 'Скриншоты'])
  })

  it('filters scopes and respects nested search without hiding folders', () => {
    const mineRoot = filterPickerItems({
      personalItems: personal,
      commonFiles: common,
      scope: 'mine',
      folderId: null,
      query: '',
      onlyCompatible: true,
      accept: chatAccept,
    })
    expect(mineRoot.map(i => i.id)).toEqual(['f-root'])

    const nestedSearch = filterPickerItems({
      personalItems: personal,
      commonFiles: common,
      scope: 'mine',
      folderId: 'f-root',
      query: 'banner',
      onlyCompatible: true,
      accept: chatAccept,
    })
    expect(nestedSearch.map(i => i.id)).toEqual(['img-ok'])

    const sharedRoot = filterPickerItems({
      personalItems: personal,
      commonFiles: common,
      scope: 'shared',
      folderId: null,
      query: '',
      onlyCompatible: true,
      accept: chatAccept,
    })
    expect(sharedRoot.map(i => i.id)).toEqual(['f-shared'])

    const commonFiltered = filterPickerItems({
      personalItems: personal,
      commonFiles: common,
      scope: 'common',
      folderId: null,
      query: 'alex',
      onlyCompatible: true,
      accept: chatAccept,
    })
    expect(commonFiltered.map(i => i.id)).toEqual(['common-1'])

    const linksAll = filterPickerItems({
      personalItems: personal,
      commonFiles: common,
      scope: 'links',
      folderId: null,
      query: '',
      onlyCompatible: false,
      accept: chatAccept,
    })
    expect(linksAll.map(i => i.id)).toEqual(['vid-1'])
  })

  it('evaluates eligibility and formats labels accurately', () => {
    const huge = personal.find(i => i.id === 'img-big')!
    const clip = personal.find(i => i.id === 'vid-1')!
    expect(evaluateFileEligibility(huge as any, chatAccept)).toEqual({ ok: false, reason: 'Больше 20 МиБ' })
    expect(evaluateFileEligibility(clip as any, chatAccept)).toEqual({ ok: false, reason: 'Неподдерживаемый формат' })
    expect(fileFormatLabel({ name: 'clip.mp4', mime: 'video/mp4' })).toBe('MP4')
    expect(fileFormatLabel({ name: 'spawn.webp', mime: 'image/webp' })).toBe('WebP')
    const [legacyGif] = normalizeCommonDrive({
      files: [{ ...common[0]!, name: 'loop.gif', mime: 'application/octet-stream' }],
    })
    expect(legacyGif?.mime).toBe('image/gif')
    expect(evaluateFileEligibility(legacyGif!, chatAccept).ok).toBe(true)
  })
})

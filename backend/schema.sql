PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(
 id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, email TEXT UNIQUE COLLATE NOCASE NOT NULL,
 password TEXT NOT NULL, minecraft TEXT UNIQUE, quota INTEGER NOT NULL DEFAULT 1073741824 CHECK(quota>=0),
 skin BLOB, cape BLOB, wings BLOB, thin INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
 minecraftName TEXT, minecraftNameChangedAt TEXT, displayNameChangedAt TEXT,
 avatar BLOB, avatarRevision INTEGER NOT NULL DEFAULT 0,
 officialSkinValue TEXT, officialSkinSignature TEXT, officialSkinAt INTEGER,
 officialSkin BLOB, officialCape BLOB, officialWings BLOB, officialThin INTEGER NOT NULL DEFAULT 0,
 chatNameStyle TEXT NOT NULL DEFAULT 'minecraft' CHECK(chatNameStyle IN ('minecraft','display')));
CREATE TABLE IF NOT EXISTS account_handles(
 userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 handle TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS roles(
 id TEXT PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE NOT NULL,color TEXT NOT NULL,position INTEGER NOT NULL,
 allow TEXT NOT NULL,deny TEXT NOT NULL,system INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS role_gradients(
 roleId TEXT PRIMARY KEY REFERENCES roles(id) ON DELETE CASCADE,
 gradientEnd TEXT NOT NULL,gradientStops TEXT);
CREATE TABLE IF NOT EXISTS membership(
 userId TEXT REFERENCES users(id),roleId TEXT REFERENCES roles(id) ON DELETE CASCADE,PRIMARY KEY(userId,roleId));
CREATE TABLE IF NOT EXISTS minecraft_permission_nodes(
 node TEXT PRIMARY KEY NOT NULL);
CREATE TABLE IF NOT EXISTS minecraft_role_permissions(
 roleId TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
 node TEXT NOT NULL REFERENCES minecraft_permission_nodes(node),
 allowed INTEGER NOT NULL CHECK(allowed IN (0,1)), PRIMARY KEY(roleId,node));
CREATE TABLE IF NOT EXISTS instance_owners(
 userId TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS instance_owner_bootstrap(
 id INTEGER PRIMARY KEY CHECK(id=1),initialized INTEGER NOT NULL CHECK(initialized IN (0,1)));
CREATE TABLE IF NOT EXISTS sessions(
 hash TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id),kind TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS broker_games(
 gameSession TEXT PRIMARY KEY, desktopSession TEXT NOT NULL, userId TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS game_connections(
 id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS connections_by_session ON game_connections(session);
CREATE TABLE IF NOT EXISTS devices(
 hash TEXT PRIMARY KEY,code TEXT UNIQUE,kind TEXT NOT NULL,userId TEXT REFERENCES users(id),expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tickets(
 hash TEXT PRIMARY KEY,session TEXT REFERENCES sessions(hash) ON DELETE CASCADE,nonce TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth(
 state TEXT PRIMARY KEY,browser TEXT NOT NULL,verifier TEXT NOT NULL,session TEXT REFERENCES sessions(hash) ON DELETE CASCADE,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS registrations(hash TEXT PRIMARY KEY,minecraft TEXT NOT NULL,minecraftName TEXT,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS files(
 id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,size INTEGER NOT NULL,
 mime TEXT NOT NULL,createdAt TEXT NOT NULL,share TEXT UNIQUE,parentId TEXT,starred INTEGER NOT NULL DEFAULT 0,trashedAt TEXT,shareName TEXT);
CREATE INDEX IF NOT EXISTS byOwner ON files(ownerId);
CREATE TABLE IF NOT EXISTS shared_drive_settings(
 id INTEGER PRIMARY KEY CHECK(id=1),quota INTEGER NOT NULL CHECK(quota>=0));
CREATE TABLE IF NOT EXISTS upload_settings(
 id INTEGER PRIMARY KEY CHECK(id=1),
 chatMediaMaxBytes INTEGER NOT NULL CHECK(chatMediaMaxBytes>0),
 diskFileMaxBytes INTEGER CHECK(diskFileMaxBytes IS NULL OR diskFileMaxBytes>0));
CREATE TABLE IF NOT EXISTS shared_drive_files(
 id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,size INTEGER NOT NULL,
 mime TEXT NOT NULL,createdAt TEXT NOT NULL,share TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS drive_previews(
 fileId TEXT PRIMARY KEY NOT NULL REFERENCES files(id) ON DELETE CASCADE,
 data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS shared_drive_previews(
 fileId TEXT PRIMARY KEY NOT NULL REFERENCES shared_drive_files(id) ON DELETE CASCADE,
 data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS watermedia_links(
 id TEXT PRIMARY KEY,fileId TEXT NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
 ownerId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,createdAt TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS watermediaFile ON watermedia_links(fileId);
CREATE TABLE IF NOT EXISTS watermedia_playlists(
 id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 state TEXT NOT NULL CHECK(state IN ('queued','processing','ready','error')),
 createdAt TEXT NOT NULL,error TEXT,attempt TEXT,leaseUntil TEXT);
CREATE INDEX IF NOT EXISTS watermediaPlaylistOwner ON watermedia_playlists(ownerId,createdAt);
CREATE INDEX IF NOT EXISTS watermediaPlaylistQueue ON watermedia_playlists(state,createdAt);
CREATE TABLE IF NOT EXISTS watermedia_playlist_files(
 playlistId TEXT NOT NULL REFERENCES watermedia_playlists(id) ON DELETE CASCADE,
 fileId TEXT NOT NULL,name TEXT NOT NULL,position INTEGER NOT NULL,
 PRIMARY KEY(playlistId,position),UNIQUE(playlistId,fileId));
CREATE INDEX IF NOT EXISTS watermediaPlaylistSource ON watermedia_playlist_files(fileId);
CREATE TABLE IF NOT EXISTS watermedia_tokens(
 hash TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 session TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS watermediaTokenExpires ON watermedia_tokens(expires);
CREATE TABLE IF NOT EXISTS folders(
 id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,parentId TEXT REFERENCES folders(id),starred INTEGER NOT NULL DEFAULT 0,trashedAt TEXT,createdAt TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS folderOwner ON folders(ownerId);
CREATE TABLE IF NOT EXISTS drive_grants(
 id TEXT PRIMARY KEY,targetId TEXT NOT NULL,targetType TEXT NOT NULL CHECK(targetType IN ('file','folder')),
 userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,role TEXT NOT NULL CHECK(role IN ('editor','viewer')),UNIQUE(targetId,targetType,userId));
CREATE INDEX IF NOT EXISTS driveGrantTarget ON drive_grants(targetType,targetId);
CREATE TABLE IF NOT EXISTS drive_stars(
 targetType TEXT NOT NULL CHECK(targetType IN ('file','folder')),targetId TEXT NOT NULL,
 userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 PRIMARY KEY(targetType,targetId,userId));
CREATE INDEX IF NOT EXISTS driveStarUser ON drive_stars(userId,targetType,targetId);
CREATE TABLE IF NOT EXISTS packs(
 id TEXT PRIMARY KEY,ownerId TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,kind TEXT NOT NULL,official INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pack_limits(
 packId TEXT PRIMARY KEY REFERENCES packs(id) ON DELETE CASCADE,
 points INTEGER NOT NULL CHECK(points BETWEEN 0 AND 2147483647));
CREATE TABLE IF NOT EXISTS items(
 id TEXT PRIMARY KEY,packId TEXT REFERENCES packs(id) ON DELETE CASCADE,fileId TEXT REFERENCES files(id) ON DELETE RESTRICT,
 name TEXT NOT NULL,UNIQUE(packId,name),UNIQUE(packId,fileId));
CREATE TABLE IF NOT EXISTS pack_item_meta(
 itemId TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
 sortOrder INTEGER NOT NULL DEFAULT 0,
 hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
 points INTEGER NOT NULL DEFAULT 1 CHECK(points IN (1,3)));
CREATE TABLE IF NOT EXISTS collection(
 userId TEXT REFERENCES users(id),packId TEXT REFERENCES packs(id) ON DELETE CASCADE,PRIMARY KEY(userId,packId));
CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,ownerId TEXT REFERENCES users(id),text TEXT,createdAt TEXT);
CREATE TABLE IF NOT EXISTS sanctions(
 id TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES users(id), issuedBy TEXT NOT NULL REFERENCES users(id),
 kind TEXT NOT NULL CHECK(kind IN ('ban','mute','warning')), reason TEXT NOT NULL, createdAt TEXT NOT NULL,
 untilAt TEXT, revoked TEXT, revokedBy TEXT REFERENCES users(id));
CREATE INDEX IF NOT EXISTS sanctions_subject ON sanctions(subject,revoked,untilAt);
CREATE TABLE IF NOT EXISTS complaints(
 id TEXT PRIMARY KEY, author TEXT NOT NULL REFERENCES users(id), subject TEXT NOT NULL REFERENCES users(id),
 reason TEXT NOT NULL, createdAt TEXT NOT NULL, resolved TEXT, resolution TEXT, resolvedBy TEXT REFERENCES users(id));
CREATE TABLE IF NOT EXISTS messages(messageId TEXT PRIMARY KEY,author TEXT REFERENCES users(id),text TEXT,createdAt TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,actor TEXT REFERENCES users(id),operation TEXT,target TEXT,createdAt TEXT,detail TEXT);
CREATE TABLE IF NOT EXISTS identities(
 userId TEXT PRIMARY KEY REFERENCES users(id),profileId TEXT UNIQUE NOT NULL,kind TEXT NOT NULL,createdAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challenges(
 nonce TEXT PRIMARY KEY,session TEXT REFERENCES sessions(hash) ON DELETE CASCADE,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admissions(
 session TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,profileId TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS skin_history(
 id TEXT PRIMARY KEY,
 userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 sha256 TEXT NOT NULL,
 thin INTEGER NOT NULL DEFAULT 0 CHECK(thin IN (0,1)),
 data BLOB NOT NULL,
 createdAt INTEGER NOT NULL,
 lastUsedAt INTEGER NOT NULL,
 UNIQUE(userId,sha256,thin));
CREATE INDEX IF NOT EXISTS skin_history_user_page ON skin_history(userId,lastUsedAt DESC,id DESC);
CREATE TABLE IF NOT EXISTS outbound_proxy_settings(
 id INTEGER PRIMARY KEY CHECK(id=1), node TEXT, routes TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_server_merges(
  channelId TEXT PRIMARY KEY,
  serverName TEXT NOT NULL,
  mergedAt TEXT NOT NULL
);

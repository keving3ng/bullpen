/**
 * BULLPEN-124: Kevin sets Leon's pictures from his own chat. A photo he sends captioned /botphoto becomes Leon's
 * profile picture (setMyProfilePhoto, Bot API 9.4); captioned /groupphoto it becomes the project group's photo
 * (setChatPhoto). The bot key stays inside the Telegram client: Kevin only sends the picture.
 *
 * A forwarded photo never counts: its caption is someone else's words, not Kevin's command.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { OwnerPhoto } from '../telegram.js';
import { groupChatId } from './topics.js';

const BOT_PHOTO = /^\/botphoto(?:@\w+)?$/i;
const GROUP_PHOTO = /^\/groupphoto(?:@\w+)?$/i;
/** Telegram's own cap on a profile or chat photo upload is far above this; a portrait is well under it. */
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

export interface BotPhotoDeps {
  db: DatabaseSync;
  downloadFile: (fileId: string, maxBytes: number) => Promise<Uint8Array>;
  setProfilePhoto: (photo: Uint8Array) => Promise<void>;
  setChatPhoto: (chatId: number, photo: Uint8Array) => Promise<void>;
  reply: (text: string) => Promise<void>;
}

/** True when the photo carries /botphoto or /groupphoto from Kevin himself. */
export function isBotPhotoCommand(photo: OwnerPhoto): boolean {
  if (photo.forwarded === true) return false;
  const caption = photo.caption.trim();
  return BOT_PHOTO.test(caption) || GROUP_PHOTO.test(caption);
}

/** Sets the picture the caption names and tells Kevin how it went. Call only when isBotPhotoCommand is true. */
export async function setPhotoFromCommand(deps: BotPhotoDeps, photo: OwnerPhoto): Promise<void> {
  const forGroup = GROUP_PHOTO.test(photo.caption.trim());
  const chatId = forGroup ? groupChatId(deps.db) : undefined;
  if (forGroup && chatId === undefined) {
    await deps.reply('There is no project group yet: type /usegroup in the group first, then send the picture again.');
    return;
  }
  if (photo.fileId === undefined) {
    await deps.reply('That picture is too big to use. Send a smaller one (under 5 MB).');
    return;
  }
  try {
    const bytes = await deps.downloadFile(photo.fileId, MAX_PHOTO_BYTES);
    if (chatId === undefined) await deps.setProfilePhoto(bytes);
    else await deps.setChatPhoto(chatId, bytes);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const hint = forGroup ? ' Leon must be an admin in the group with the right to change its info.' : '';
    await deps.reply(`Telegram did not take the picture (${reason}).${hint}`);
    return;
  }
  await deps.reply(forGroup ? 'Done: that picture is now the project group\'s photo.' : 'Done: that picture is now my profile photo.');
}

export function linuxOnly(reason: string): { skip: string | false } {
  return { skip: process.platform === 'linux' ? false : `Linux only: ${reason}` };
}

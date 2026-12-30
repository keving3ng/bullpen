import type { Notifier } from '../messaging/notifier.js';
import type { Job } from '../store/jobs.js';

export function createInterruptedJobNotice(notifier: Pick<Notifier, 'notify'>): (job: Job) => Promise<void> {
  return async (job) => {
    if (job.delivery !== 'telegram') return;
    const name = job.name.replaceAll('-', ' ');
    await notifier.notify({
      kind: 'command_reply',
      message: 'job.interrupted',
      text: `I restarted while the scheduled job "${name}" was running, so its message may be missing. It runs again at its next set time.`,
    });
  };
}

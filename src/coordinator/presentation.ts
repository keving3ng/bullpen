import { artifactPicture, pictureType } from '../clients/workbench-artifacts.js';
import type { ArtifactUploader } from '../clients/workbench-artifacts.js';
import { errorMessage } from '../errors.js';
import type { Notice } from '../messaging/notifier.js';
import type { Redactor } from '../store/redact.js';
import { readChoiceImages } from './choice-images.js';
import type { Decision } from './finalize.js';
import { PROPOSAL_AGENT } from './repo-proposal.js';
import type { ProposalRequest, RepoProposalOutcome } from './repo-proposal.js';
import type { Choice, ResultPicture } from './result.js';

export interface ChoiceQuestion {
  ticket: string;
  question: string;
  options: readonly string[];
  images: readonly Uint8Array[];
}

export type ResultPictures = { shots: { caption: string; bytes: Uint8Array }[] } | { problem: string };

export interface PresentationDeps {
  redactor: Pick<Redactor, 'redact'>;
  artifacts: ((agent: string) => ArtifactUploader) | undefined;
  askWithImages: ((question: ChoiceQuestion) => Promise<string>) | undefined;
  notify: ((notice: Notice) => Promise<unknown>) | undefined;
}

export interface PresentedRun {
  runId: string;
  ticketId: string;
  workbenchProject: string;
  worktreeDir: string;
  record: (kind: 'choice_ask' | 'result_pictures', payload: Record<string, unknown>) => void;
}

export interface RefusedReview {
  runId: string;
  ticketId: string;
  prUrl: string;
  message: string;
  onError: (message: string) => void;
  refusedWrite?: { ending: string; isParked: boolean };
}

export interface Presentation {
  readChoice(run: PresentedRun, choice: Choice): ChoiceQuestion | undefined;
  askChoice(run: PresentedRun, choice: ChoiceQuestion | undefined, decision: Decision): Promise<void>;
  readPictures(worktreeDir: string, pictures: readonly ResultPicture[]): ResultPictures;
  showPictures(run: PresentedRun, pictures: ResultPictures | undefined, decision: Decision): Promise<Decision>;
  notifyRefusedReview(review: RefusedReview): Promise<void>;
  uploader(agent: string): ArtifactUploader;
}

function missingPictures(problems: readonly string[]): string {
  return `Pictures that could not be shown:\n${problems.map((line) => `- ${line}`).join('\n')}`;
}

function picturesNote(pictures: number, problems: readonly string[]): string {
  const shown = pictures === 0 ? '' : ` It shows ${pictures} picture${pictures === 1 ? '' : 's'} from the repo.`;
  return problems.length === 0 ? shown : `${shown}\n${missingPictures(problems)}`;
}

export function proposalNote(path: ProposalRequest['path'], outcome: RepoProposalOutcome): string {
  if (outcome.kind === 'already_filed') return `${path} was already filed in Workbench with this content.`;
  const where = outcome.review ? `filed ${path} in Kevin's Workbench review queue` : `published ${path} in Workbench without review, as it asks for no decision`;
  return `Bullpen ${where} (document ${outcome.docId}).${picturesNote(outcome.pictures, outcome.pictureProblems)}`;
}

function refusalNotice({ runId, ticketId, prUrl, refusedWrite }: RefusedReview, refusal: string): Pick<Notice, 'message' | 'ref' | 'text'> {
  if (refusedWrite === undefined) {
    return {
      message: 'pr.review_refused',
      ref: `pr-review-refused:${runId}`,
      text: `${ticketId} is in Workbench review and its pull request ${prUrl} is decided, but Workbench will not let Bullpen move it out of review (${refusal}). Decide it in Workbench yourself.`,
    };
  }
  const left = refusedWrite.isParked ? 'The ticket is now blocked with this reason.' : 'The ticket could not be parked either, so it still says it waits on the pull request.';
  return {
    message: 'pr.write_refused',
    ref: `pr-write-refused:${runId}`,
    text: `${ticketId}: pull request ${prUrl} ${refusedWrite.ending}, but for a day Workbench refused to record that on the ticket (${refusal}). Bullpen stopped trying. ${left} Update it in Workbench yourself.`,
  };
}

export function createPresentation(deps: PresentationDeps): Presentation {
  const safeError = (error: unknown): string => deps.redactor.redact(errorMessage(error));

  const uploader = (agent: string): ArtifactUploader =>
    deps.artifacts?.(agent) ?? (async () => {
      throw new Error('this Bullpen has no Workbench artifact uploader');
    });

  const uploadPicture = async (run: PresentedRun, bytes: Uint8Array, index: number): Promise<string> => {
    const type = pictureType(bytes);
    if (type === undefined) throw new Error('it is not a PNG or JPEG');
    const { id } = await uploader(PROPOSAL_AGENT)({
      projectId: run.workbenchProject,
      filename: `${run.ticketId}-${index + 1}.${type.extension}`,
      mimeType: type.mime,
      bytes,
      source: { external: false, source: 'bullpen-result', ticket: run.ticketId },
      sourceKey: `bullpen-result/${run.runId}/${index}`,
    });
    return id;
  };

  return {
    uploader,

    readChoice: (run, choice) => {
      if (deps.askWithImages === undefined) return undefined;
      try {
        return { ticket: run.ticketId, question: choice.question, options: choice.options, images: readChoiceImages(run.worktreeDir, choice.images) };
      } catch (error) {
        run.record('choice_ask', { runId: run.runId, status: 'refused', message: safeError(error) });
        return undefined;
      }
    },

    askChoice: async (run, choice, decision) => {
      if (choice === undefined || decision.kind !== 'blocked' || deps.askWithImages === undefined) return;
      try {
        const outcome = await deps.askWithImages(choice);
        run.record('choice_ask', { runId: run.runId, status: 'done', outcome: deps.redactor.redact(outcome) });
      } catch (error) {
        run.record('choice_ask', { runId: run.runId, status: 'failed', message: safeError(error) });
      }
    },

    readPictures: (worktreeDir, pictures) => {
      try {
        const images = readChoiceImages(worktreeDir, pictures.map((picture) => picture.path));
        return { shots: pictures.map((picture, index) => ({ caption: picture.caption, bytes: images[index] ?? new Uint8Array() })) };
      } catch (error) {
        return { problem: errorMessage(error) };
      }
    },

    showPictures: async (run, pictures, decision) => {
      if (pictures === undefined || decision.kind !== 'done') return decision;
      const lines: string[] = [];
      const problems: string[] = 'problem' in pictures ? [`the pictures could not be read: ${pictures.problem}`] : [];
      const shots = 'shots' in pictures ? pictures.shots : [];
      for (const [index, shot] of shots.entries()) {
        const caption = deps.redactor.redact(shot.caption);
        try {
          lines.push(artifactPicture(caption, await uploadPicture(run, shot.bytes, index)));
        } catch (error) {
          problems.push(`"${caption}" could not be uploaded: ${errorMessage(error)}`);
        }
      }
      const safeProblems = problems.map((problem) => deps.redactor.redact(problem));
      run.record('result_pictures', { runId: run.runId, shown: lines.length, problems: safeProblems });
      const shown = lines.length === 0 ? '' : `\n\nPictures:\n\n${lines.join('\n\n')}`;
      const missing = safeProblems.length === 0 ? '' : `\n\n${missingPictures(safeProblems)}`;
      return { ...decision, result: { ...decision.result, summary: `${decision.result.summary}${shown}${missing}` } };
    },

    notifyRefusedReview: async (review) => {
      try {
        await deps.notify?.({
          kind: 'job_report',
          tickets: [{ id: review.ticketId }],
          ...refusalNotice(review, deps.redactor.redact(review.message)),
        });
      } catch (error) {
        review.onError(errorMessage(error));
      }
    },
  };
}

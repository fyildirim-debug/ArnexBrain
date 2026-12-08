import type { KeyBackdropChoice } from './processing.js';
import { TEXT_DIRECTION, findPreset, wantsText } from './presets.js';

/**
 * Prompt fragments sent to the model. The mask guide works around the fact that Codex's built-in
 * tool takes no mask: the region to change is shown as a marked copy, and the unmarked area is
 * afterwards restored to its original pixels with blendThroughMask.
 */

/** A short edit instruction ("make it green") must not be read as a new description */
export const EDIT_DIRECTION =
  'EDIT MODE — the supplied image is the subject and the starting point. Return that '
  + 'same picture with only the requested change applied: keep its subject, framing, '
  + 'composition, colours, lighting and every detail the instruction does not mention. '
  + 'Do not start a new picture, do not substitute a different subject, and never '
  + 'typeset the instruction itself — the words of the instruction must not appear '
  + 'anywhere in the image. The instruction may be terse or written in another language; read '
  + 'it as a change to make to the picture you were given.';

const BACKDROP_NAMES: Record<KeyBackdropChoice, string> = {
  green: 'chroma key green (#00B140)',
  magenta: 'chroma key magenta (#FF00FF)',
  blue: 'chroma key blue (#0047FF)',
};

/** Asks for a background flat enough to key out later (the chroma path of a transparent PNG) */
const CHROMA_INSTRUCTION =
  'Place the subject completely isolated on a perfectly flat {backdrop} background. '
  + 'The background must be one solid uniform colour with no gradient, texture, pattern, shadow, reflection or prop, '
  + 'and the whole subject must stay inside the frame. '
  + 'Nothing on the subject may be the same colour as the background — no background-coloured details, '
  + 'trim, glow, rim light or reflection anywhere on it. '
  + 'No contact shadow and no shadow cast onto the background beneath the subject.';

export const chromaInstruction = (backdrop: KeyBackdropChoice): string => CHROMA_INSTRUCTION.replace('{backdrop}', BACKDROP_NAMES[backdrop]);

/** A transparent source is flattened onto a solid backdrop before sending: the model must know that colour is empty space */
export const keepBackdropInstruction = (backdrop: KeyBackdropChoice): string =>
  `The flat ${BACKDROP_NAMES[backdrop]} area in the supplied image is empty transparent background, `
  + 'not part of the picture. Leave it exactly as that flat uniform colour: draw nothing there, cast no '
  + 'shadow or reflection onto it, and do not extend the subject into it unless the instruction '
  + 'explicitly asks for something in that area.';

export const MASK_DIRECTION =
  'MASKED EDIT — the second supplied image is a guide: the area tinted magenta marks the ONLY region '
  + 'to change. Apply the instruction inside that region, blend it naturally into its surroundings, and '
  + 'keep everything outside it identical to the first image. Do not add any magenta tint to the result.';

/** Background removal instruction; transparency comes from the chroma instruction or native transparency */
export const BACKGROUND_REMOVAL_INSTRUCTION = 'Remove the background completely. Keep the main subject exactly as it is (shape, colours, details, edges); nothing else stays in the picture.';

export interface PromptPlan {
  preset: string;
  prompt: string;
  edit: boolean;
  /** transparency through chroma key: the flat backdrop colour requested */
  backdrop?: KeyBackdropChoice | null;
  /** the transparent source was flattened onto this colour */
  sourceBackdrop?: KeyBackdropChoice | null;
  mask?: boolean;
  /** native transparency (transparent_background) */
  nativeTransparent?: boolean;
}

/** The user's description + the preset's art direction + the rules that apply */
export function promptText(p: PromptPlan): string {
  const parts: string[] = [];
  if (p.edit) parts.push(EDIT_DIRECTION);
  parts.push(findPreset(p.preset).direction(p.prompt.trim()));
  // A text request overrides the preset's no-text rule; otherwise "write congratulations underneath" is silently ignored
  if (wantsText(p.prompt)) parts.push(TEXT_DIRECTION);
  if (p.backdrop) parts.push(chromaInstruction(p.backdrop));
  if (p.sourceBackdrop) parts.push(keepBackdropInstruction(p.sourceBackdrop));
  if (p.mask) parts.push(MASK_DIRECTION);
  if (p.nativeTransparent) parts.push('Output a genuinely transparent background (real alpha), not a painted checkerboard.');
  return parts.join('\n\n');
}

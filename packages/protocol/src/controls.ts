import { z } from 'zod';
import { PROTOCOL_VERSION } from './events.ts';

const v = { v: z.literal(PROTOCOL_VERSION) };

/** Bit flags, the values CDP's Input domain uses. */
export const Modifier = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;

export const PauseControl = z.object({ ...v, type: z.literal('pause') });
export const ResumeControl = z.object({ ...v, type: z.literal('resume') });
/** Ask for human control. The engine stops at the next step boundary. */
export const TakeoverControl = z.object({ ...v, type: z.literal('takeover') });
/** Give control back to the engine. */
export const HandBackControl = z.object({ ...v, type: z.literal('handback') });
/** At a gate: do not perform the gated step, continue with the next one. */
export const SkipControl = z.object({ ...v, type: z.literal('skip') });
export const AbortControl = z.object({ ...v, type: z.literal('abort') });

/** Coordinates are viewport CSS pixels, already mapped from the canvas by the UI. */
export const MouseInput = z.object({
  ...v,
  type: z.literal('input.mouse'),
  action: z.enum(['move', 'down', 'up']),
  x: z.number(),
  y: z.number(),
  button: z.enum(['none', 'left', 'middle', 'right']),
  /** Bit mask of buttons currently held: left 1, right 2, middle 4. */
  buttons: z.number().int(),
  clickCount: z.number().int(),
  modifiers: z.number().int(),
});

export const WheelInput = z.object({
  ...v,
  type: z.literal('input.wheel'),
  x: z.number(),
  y: z.number(),
  deltaX: z.number(),
  deltaY: z.number(),
  modifiers: z.number().int(),
});

export const KeyInput = z.object({
  ...v,
  type: z.literal('input.key'),
  action: z.enum(['down', 'up']),
  /** `KeyboardEvent.key`. */
  key: z.string(),
  /** `KeyboardEvent.code`. */
  code: z.string(),
  /** Text the key produces, when it produces any. */
  text: z.string().nullable(),
  keyCode: z.number().int(),
  modifiers: z.number().int(),
  repeat: z.boolean(),
});

/** Pasted text, inserted as one unit. */
export const TextInput = z.object({ ...v, type: z.literal('input.text'), text: z.string() });

export const Control = z.discriminatedUnion('type', [
  PauseControl,
  ResumeControl,
  TakeoverControl,
  HandBackControl,
  SkipControl,
  AbortControl,
  MouseInput,
  WheelInput,
  KeyInput,
  TextInput,
]);
export type Control = z.infer<typeof Control>;
export type ControlType = Control['type'];
export type ControlOf<T extends ControlType> = Extract<Control, { type: T }>;

export type ControlInput = { [T in ControlType]: Omit<ControlOf<T>, 'v'> }[ControlType];

export function makeControl(input: ControlInput): Control {
  return { v: PROTOCOL_VERSION, ...input } as Control;
}

export function isInputControl(control: Control): boolean {
  return control.type.startsWith('input.');
}

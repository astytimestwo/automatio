/**
 * Test adapters and internals for unit tests. Nothing here belongs in a real run:
 * results produced with these providers are never measurements.
 */
export { FixtureProvider, RecordingProvider, ScriptedProvider, isTestProvider } from './providers/fixture.ts';
export type { RecordedCall } from './providers/fixture.ts';
export { buildTree, captureRaw } from './snapshot.ts';
export type { PageTree, RawSnapshot, TreeNode, TreeOptions } from './snapshot.ts';
export { buildUserText, answerJsonSchema, parseAnswer, SYSTEM_TARGET, SYSTEM_EXTRACT } from './healer/prompt.ts';
export { usageFromInteraction } from './providers/gemini.ts';
export { pageLib, onElement, onElements, onPage } from './inpage.ts';
export type { ElementFacts, ProbeInfo } from './inpage.ts';
export { wasDispatched } from './playwright.ts';
export { BusyTracker, pollUntil, probeOnce } from './probe.ts';
export { EventBus } from './bus.ts';
export { TraceWriter } from './trace.ts';

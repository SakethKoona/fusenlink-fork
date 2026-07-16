/**
 * Tests for the bulk-message (Bulk AI Outreach) feature:
 *  - the composite linkedin.bulk-outreach selector registry has every key the
 *    playbook references (scraping + per-profile messaging),
 *  - the aiCall input object bundles the natural-language instruction (from
 *    $settings.outreachInstruction) and the scraped $profile via resolveValue,
 *    which is what actually reaches the AI provider.
 */
import { DEFAULT_PLAYBOOKS } from '../src/defaults/playbooks.js';
import { DEFAULT_SELECTOR_REGISTRIES } from '../src/defaults/selectors.js';
import { resolveValue } from '../src/content/expression.js';

describe('bulk-message playbook', () => {
  const pb = DEFAULT_PLAYBOOKS['bulk-message'];

  test('exists and is wired to the composite registry with review trust', () => {
    expect(pb).toBeTruthy();
    expect(pb.selectors).toBe('linkedin.bulk-outreach');
    // 'review' keeps a human in the loop; the editable prompt is that gate and the
    // writes it approves are marked skipReview to avoid double-prompting.
    expect(pb.trustLevel).toBe('review');
  });

  test('pre-approved write actions are marked skipReview', () => {
    const forEach = pb.steps.find(s => s.action === 'forEach');
    const guard = forEach.steps.find(s => s.action === 'conditional');
    const sendBranch = guard.onTrue.find(
      s => s.action === 'conditional' && s.condition === "$approval === 'Send'"
    );
    const writes = sendBranch.onTrue.filter(s => s.action === 'click' || s.action === 'typeText');
    expect(writes.length).toBe(3); // open, type, send
    expect(writes.every(s => s.skipReview === true)).toBe(true);
  });

  test('approval prompt is an editable draft-approval that feeds the sent text', () => {
    const forEach = pb.steps.find(s => s.action === 'forEach');
    const guard = forEach.steps.find(s => s.action === 'conditional');
    // The prompt lives on the review path: the onFalse branch of the autoSend gate.
    const autoGate = guard.onTrue.find(
      s => s.action === 'conditional' && s.condition === '$settings.autoSend'
    );
    const promptStep = autoGate.onFalse.find(s => s.action === 'prompt');
    expect(promptStep.body.__type).toBe('draft-approval');
    expect(promptStep.textVar).toBe('finalMessage');
    expect(promptStep.options).toEqual(['Send', 'Skip', 'Stop']);

    // The Send branch must type/log the edited $finalMessage, not the raw draft.
    const sendBranch = guard.onTrue.find(
      s => s.action === 'conditional' && s.condition === "$approval === 'Send'"
    );
    const typeStep = sendBranch.onTrue.find(s => s.action === 'typeText');
    expect(typeStep.text).toBe('$finalMessage');
  });

  test('review is the default; autoSend is an explicit opt-in with a failed-draft guard', () => {
    // Default posture: human-in-the-loop review, autoSend off.
    expect(pb.settings.autoSend).toBe(false);

    const forEach = pb.steps.find(s => s.action === 'forEach');
    const guard = forEach.steps.find(s => s.action === 'conditional');
    const autoGate = guard.onTrue.find(
      s => s.action === 'conditional' && s.condition === '$settings.autoSend'
    );
    expect(autoGate).toBeTruthy();

    // Auto path must gate on $draft.message: a swallowed aiCall failure leaves
    // it empty, and auto mode must Skip rather than send an empty message.
    const draftGuard = autoGate.onTrue.find(
      s => s.action === 'conditional' && s.condition === '$draft.message'
    );
    expect(draftGuard).toBeTruthy();
    const approve = draftGuard.onTrue.find(s => s.action === 'setVar' && s.var === 'approval');
    expect(approve.value).toBe('Send');
    const finalMsg = draftGuard.onTrue.find(s => s.action === 'setVar' && s.var === 'finalMessage');
    expect(finalMsg.value).toBe('$draft.message');
    const skip = draftGuard.onFalse.find(s => s.action === 'setVar' && s.var === 'approval');
    expect(skip.value).toBe('Skip');
  });

  test('composite registry exposes both scraping and messaging keys', () => {
    const reg = DEFAULT_SELECTOR_REGISTRIES['linkedin.bulk-outreach'];
    const required = [
      'searchResultCard', 'cardName', 'cardHeadline', 'cardLink',
      'profileName', 'profileHeadline', 'messageButton',
      'messageInput', 'sendMessageButton'
    ];
    for (const key of required) {
      expect(reg[key]).toBeTruthy();
      expect(Array.isArray(reg[key].strategies)).toBe(true);
    }
  });

  test('messageInput requires visible so it cannot target a hidden stale chat bubble', () => {
    const reg = DEFAULT_SELECTOR_REGISTRIES['linkedin.bulk-outreach'];
    // The base linkedin.messaging.messageInput has no filters, which let findOne
    // match a minimized bubble holding an old draft while sendMessageButton (which
    // filters on visible) matched the open box — text went to the wrong element.
    expect(reg.messageInput.filters).toContain('visible');
    // Both must agree on visibility or they can resolve to different conversations.
    expect(reg.sendMessageButton.filters).toContain('visible');
  });

  test('aiCall input resolves instruction + profile into the AI payload', () => {
    // Locate the aiCall step's input template inside the forEach body.
    const forEach = pb.steps.find(s => s.action === 'forEach');
    const guard = forEach.steps.find(s => s.action === 'conditional');
    const aiCall = guard.onTrue.find(s => s.action === 'aiCall');
    expect(aiCall.input).toEqual({
      instruction: '$settings.outreachInstruction',
      profile: '$profile'
    });

    const vars = {
      settings: { outreachInstruction: 'Congratulate them on the new role' },
      profile: { name: 'Ada Lovelace', headline: 'CTO at Analytical Engines' }
    };
    const resolved = resolveValue(aiCall.input, vars);
    expect(resolved).toEqual({
      instruction: 'Congratulate them on the new role',
      profile: { name: 'Ada Lovelace', headline: 'CTO at Analytical Engines' }
    });
  });
});

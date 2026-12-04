/**
 * Tests for platform/tabs.ts — `activateTab`, the one wrapper that changes
 * which tab is in front (the podcast mini-player's "back to the source tab").
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';

const getMock = vi.fn();
const updateMock = vi.fn();
const windowUpdateMock = vi.fn();
vi.stubGlobal('chrome', {
  tabs: { get: getMock, update: updateMock },
  windows: { update: windowUpdateMock },
});

import { activateTab } from '../../src/platform/tabs';

describe('platform/tabs', () => {
  beforeEach(() => {
    getMock.mockReset();
    updateMock.mockReset();
    windowUpdateMock.mockReset();
  });

  it('activateTab activates the tab and focuses its window', async () => {
    getMock.mockResolvedValue({ id: 42, windowId: 7 });
    updateMock.mockResolvedValue({});
    windowUpdateMock.mockResolvedValue({});
    await expect(activateTab(42)).resolves.toBe(true);
    expect(getMock).toHaveBeenCalledWith(42);
    expect(updateMock).toHaveBeenCalledWith(42, { active: true });
    expect(windowUpdateMock).toHaveBeenCalledWith(7, { focused: true });
  });

  it('activateTab resolves false (and touches nothing) when the tab is gone', async () => {
    getMock.mockRejectedValue(new Error('No tab with id: 42.'));
    await expect(activateTab(42)).resolves.toBe(false);
    expect(updateMock).not.toHaveBeenCalled();
    expect(windowUpdateMock).not.toHaveBeenCalled();
  });
});

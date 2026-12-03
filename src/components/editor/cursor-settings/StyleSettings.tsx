import { isMacRuntime } from '../../../utils/platform';
import React, { useRef, useState, useEffect, useCallback } from 'react';
import { EyeOff } from 'lucide-react';
import { CursorStylePreview, type CursorStyle } from './CursorStylePreview';
import { DEFAULT_VISUAL_SETTINGS, useEditorStore, type VisualSettings } from '../../../stores/editor';

import { timelineDuration } from '../../../utils/timeline/previewTimeline';

interface StyleSettingsProps {
  visualSettings: VisualSettings;
  updateVisualSettings: (settings: Partial<VisualSettings>) => void;
  isExporting?: boolean;
}

const cursorStyles: { id: CursorStyle; label: string }[] = [
  { id: 'pointer', label: 'Pointer' },
  { id: 'circle', label: 'Circle' },
  { id: 'filled', label: 'Filled' },
  { id: 'outline', label: 'Outline' },
  { id: 'dotted', label: 'Dotted' },
];

const clickEffects = [
  { id: 'none' as const, label: 'None' },
  { id: 'circle' as const, label: 'Circle' },
  { id: 'ripple' as const, label: 'Ripple' },
];

export const StyleSettings: React.FC<StyleSettingsProps> = ({
  visualSettings,
  updateVisualSettings,
  isExporting = false
}) => {
  const changeLoopDuration = (loopDurationMs: number) => {
    updateVisualSettings({ loopDurationMs });
    const state = useEditorStore.getState();
    state.setCurrentTime(Math.max(0, timelineDuration(state) - loopDurationMs));
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showLeftFade, setShowLeftFade] = useState(false);
  const [showRightFade, setShowRightFade] = useState(false);

  const checkScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const { scrollLeft, scrollWidth, clientWidth } = el;
    setShowLeftFade(scrollLeft > 0);
    setShowRightFade(scrollLeft < scrollWidth - clientWidth - 1);
  }, []);

  useEffect(() => {
    checkScroll();
    const el = scrollRef.current;
    if (el) {
      el.addEventListener('scroll', checkScroll);
      // Also check on resize
      const resizeObserver = new ResizeObserver(checkScroll);
      resizeObserver.observe(el);
      return () => {
        el.removeEventListener('scroll', checkScroll);
        resizeObserver.disconnect();
      };
    }
  }, [checkScroll]);

  return (
    <>
      {/* Cursor Size */}
      <div className="cursor-setting-section">
        <label className="cursor-setting-label">Cursor size</label>
        <div className="slider-with-reset">
          <input
            type="range"
            min="1"
            max="5"
            step="0.1"
            value={visualSettings.cursorScale}
            onChange={(e) => updateVisualSettings({ cursorScale: parseFloat(e.target.value) })}
            className="editor-slider"
            disabled={isExporting}
            data-testid="cursor-size-slider"
          />
          <button
            className="reset-btn"
            onClick={() => updateVisualSettings({ cursorScale: 3.0 })}
            disabled={isExporting}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="cursor-divider" />

      {/* Cursor Style */}
      <div className="cursor-setting-section">
        <label className="cursor-setting-label">Cursor style</label>
        <div className={`cursor-style-scroll-container ${showLeftFade ? 'show-left-fade' : ''} ${showRightFade ? 'show-right-fade' : ''}`}>
          <div className="cursor-style-grid" ref={scrollRef}>
            {cursorStyles.map((style) => (
              <button
                key={style.id}
                className={`cursor-style-btn ${visualSettings.cursorStyle === style.id ? 'active' : ''}`}
                onClick={() => updateVisualSettings({ cursorStyle: style.id })}
                title={style.label}
                disabled={isExporting}
                data-testid={`cursor-style-${style.id}`}
              >
                <CursorStylePreview style={style.id} />
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="cursor-divider" />

      <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <label className="cursor-setting-label">Always use pointer cursor</label>
            <span className="toggle-description">
              Don't change cursor, even if selecting text, etc.
            </span>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={visualSettings.alwaysUsePointer}
              onChange={(e) => updateVisualSettings({ alwaysUsePointer: e.target.checked })}
              disabled={isExporting}
              data-testid="always-pointer-toggle"
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <label className="cursor-setting-label">Simplify cursor changes</label>
            <span className="toggle-description">Keep shape changes around clicks and drags.</span>
          </div>
          <label className="toggle-switch">
            <input type="checkbox"
              checked={visualSettings.optimizeCursorTypes ?? true}
              onChange={(e)=>updateVisualSettings({optimizeCursorTypes:e.target.checked})}
              disabled={isExporting || visualSettings.alwaysUsePointer}
              data-testid="simplify-cursor-types-toggle" />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      {isMacRuntime && <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <label className="cursor-setting-label">Follow hover changes</label>
            <span className="toggle-description">Keep the cursor aligned when buttons and links highlight.</span>
          </div>
          <label className="toggle-switch">
            <input type="checkbox" checked={visualSettings.followHover ?? true}
              onChange={(e) => updateVisualSettings({ followHover: e.target.checked })}
              disabled={isExporting} />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>}

      <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <label className="cursor-setting-label" htmlFor="hide-idle-cursor">Hide cursor if not moving</label>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              id="hide-idle-cursor"
              checked={visualSettings.hideCursorWhenIdle}
              onChange={(e) => updateVisualSettings({ hideCursorWhenIdle: e.target.checked })}
              disabled={isExporting}
            />
            <span className="toggle-slider" />
          </label>
        </div>
        {visualSettings.hideCursorWhenIdle && (
          <>
            <label className="cursor-setting-label" htmlFor="cursor-idle-delay">
              Hide after · {(visualSettings.idleTimeout / 1000).toFixed(1)} s
            </label>
            <div className="slider-with-reset">
              <input id="cursor-idle-delay" type="range" className="editor-slider"
                min={500} max={5000} step={100} value={visualSettings.idleTimeout}
                aria-valuetext={`${visualSettings.idleTimeout / 1000} seconds`}
                onChange={(event) => updateVisualSettings({ idleTimeout: event.target.valueAsNumber })}
                disabled={isExporting} />
              <button className="reset-btn" disabled={isExporting} aria-label="Reset idle delay"
                onClick={() => updateVisualSettings({ idleTimeout: DEFAULT_VISUAL_SETTINGS.idleTimeout })}>
                Reset
              </button>
            </div>
          </>
        )}
      </div>

      <div className="cursor-divider" />

      <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <label htmlFor="loop-cursor-position" className="cursor-setting-label">Loop cursor position</label>
            <span className="toggle-description">
              Near the end of the video, cursor will move back to its initial position
            </span>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              id="loop-cursor-position"
              checked={visualSettings.loopCursorPosition}
              onChange={(e) => updateVisualSettings({ loopCursorPosition: e.target.checked })}
              disabled={isExporting}
            />
            <span className="toggle-slider" />
          </label>
        </div>
        {visualSettings.loopCursorPosition && (
          <>
            <label className="cursor-setting-label" htmlFor="cursor-loop-duration">
              Return before end · {(visualSettings.loopDurationMs / 1000).toFixed(1)} s
            </label>
            <div className="slider-with-reset">
              <input id="cursor-loop-duration" type="range" className="editor-slider"
                min={visualSettings.loopDurationMs === 500 ? 500 : 1000} max={4000}
                step={visualSettings.loopDurationMs === 500 ? 500 : 100} value={visualSettings.loopDurationMs}
                aria-valuetext={`${visualSettings.loopDurationMs / 1000} seconds`}
                onChange={(event) => changeLoopDuration(event.target.valueAsNumber)}
                disabled={isExporting} />
              <button className="reset-btn" disabled={isExporting} aria-label="Reset loop duration"
                onClick={() => changeLoopDuration(DEFAULT_VISUAL_SETTINGS.loopDurationMs)}>Reset</button>
            </div>
          </>
        )}
      </div>

      <div className="cursor-setting-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <div className="toggle-label-with-icon">
              <EyeOff size={16} />
              <label className="cursor-setting-label">Hide cursor</label>
            </div>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={visualSettings.hideCursor}
              onChange={(e) => updateVisualSettings({ hideCursor: e.target.checked })}
              disabled={isExporting}
              data-testid="hide-cursor-toggle"
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <div className="cursor-divider" />

      <div className="cursor-setting-section">
        <label className="cursor-setting-label">Click effect</label>
        <div className="click-effect-group">
          {clickEffects.map((effect) => (
            <button
              key={effect.id}
              className={`click-effect-btn ${visualSettings.clickEffect === effect.id ? 'active' : ''}`}
              onClick={() => updateVisualSettings({ clickEffect: effect.id })}
              disabled={isExporting}
              data-testid={`click-effect-${effect.id}`}
            >
              {effect.label}
            </button>
          ))}
        </div>
      </div>
      {visualSettings.clickEffect === 'ripple' && (
        <div className="cursor-setting-section">
          <label className="cursor-setting-label" htmlFor="ripple-width">
            Ripple size · {Math.round((visualSettings.rippleSize ?? 0.04) * 100)}%
          </label>
          <div className="slider-with-reset">
            <input
              id="ripple-width"
              type="range"
              min="0"
              max="100"
              step="1"
              value={Math.round((visualSettings.rippleSize ?? 0.04) * 100)}
              onChange={(event) => updateVisualSettings({ rippleSize: event.target.valueAsNumber / 100 })}
              className="editor-slider"
              disabled={isExporting}
            />
            <button className="reset-btn" disabled={isExporting}
              onClick={() => updateVisualSettings({ rippleSize: 0.04 })}>Reset</button>
          </div>
        </div>
      )}
    </>
  );
};

export default StyleSettings;

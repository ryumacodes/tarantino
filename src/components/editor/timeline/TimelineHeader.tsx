import { formatTime } from './utils';
import { useEditorStore } from '../../../stores/editor';
import { newSourceZoomRange } from '../../../utils/timeline/sourceRanges';
import { removablePreviousClip } from '../../../utils/timeline/previousClip';
import { TimelineTime } from './TimelineClock';
import React from 'react';
import {
  Trash2,
  ZoomIn,
  ZoomOut,
  Maximize2,
  RotateCcw,
  MousePointer,
  MousePointerClick,
  Scissors,
  Move,
  MoreHorizontal,
  Hand,
  Search,
  Plus
} from 'lucide-react';
import type { TimelineTool } from '../../../stores/editor/types';

interface TimelineHeaderProps {
  duration: number;
  currentTool: TimelineTool;
  setCurrentTool: (tool: TimelineTool) => void;
  snappingEnabled: boolean;
  setSnappingEnabled: (enabled: boolean) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitTimeline: () => void;
  onToggleCollapse?: () => void;
  onAddZoomBlock: (framing: 'manual' | 'automatic') => void;
  onSplitAtPlayhead: () => void;
  onRemovePreviousClip?: () => void;
  isExporting: boolean;
}

export { formatTime } from './utils';

const TimelineHeader: React.FC<TimelineHeaderProps> = ({
  duration,
  currentTool,
  setCurrentTool,
  snappingEnabled,
  setSnappingEnabled,
  onZoomIn,
  onZoomOut,
  onFitTimeline,
  onToggleCollapse,
  onAddZoomBlock,
  onSplitAtPlayhead,
  onRemovePreviousClip,
  isExporting,
}) => {
  const canAddZoom = useEditorStore(state => newSourceZoomRange(state,state.currentTime) !== null);
  const hasPointerInput = useEditorStore(state => Boolean(state.mouseEvents?.length)
    && (!state.captureMode || state.captureMode === 'display' || state.captureMode === 'window'));
  const canRemovePreviousClip = useEditorStore(state => removablePreviousClip(state,state.currentTime) !== null);
  return (
    <div className="timeline-header">
      <div className="timeline-info">
        <TimelineTime className="current-time" />
        <span className="time-separator">/</span>
        <span className="total-time">{formatTime(duration)}</span>
      </div>

      <div className="timeline-toolbar">
        {/* Tool Selection */}
        <div className="tool-group">
          <button
            className={`tool-btn ${currentTool === 'select' ? 'active' : ''}`}
            onClick={() => setCurrentTool('select')}
            title="Selection Tool (V)"
          >
            <MousePointer size={16} />
          </button>
          <button
            className={`tool-btn ${currentTool === 'scissors' ? 'active' : ''} ${isExporting ? 'disabled' : ''}`}
            onClick={() => {
              if (isExporting) return;
              setCurrentTool('scissors');
              onSplitAtPlayhead();
            }}
            title={isExporting ? "Disabled during export" : "Split at Playhead"}
            disabled={isExporting}
          >
            <Scissors size={16} />
          </button>
          <button
            className={`tool-btn ${currentTool === 'trim' ? 'active' : ''} ${isExporting ? 'disabled' : ''}`}
            onClick={() => !isExporting && setCurrentTool('trim')}
            title={isExporting ? "Disabled during export" : "Trim Tool (T)"}
            disabled={isExporting}
          >
            <MoreHorizontal size={16} />
          </button>
          <button
            className={`tool-btn ${currentTool === 'slip' ? 'active' : ''} ${isExporting ? 'disabled' : ''}`}
            onClick={() => !isExporting && setCurrentTool('slip')}
            title={isExporting ? "Disabled during export" : "Slip Tool (S)"}
            disabled={isExporting}
          >
            <Move size={16} />
          </button>
          <button
            className={`tool-btn ${currentTool === 'pan' ? 'active' : ''} ${isExporting ? 'disabled' : ''}`}
            onClick={() => !isExporting && setCurrentTool('pan')}
            title={isExporting ? "Disabled during export" : "Pan Tool (H)"}
            disabled={isExporting}
          >
            <Hand size={16} />
          </button>
        </div>

        <div className="tool-group">
          <button className="tool-btn" title="Remove previous clip (X)"
            aria-label="Remove previous clip"
            disabled={isExporting || !canRemovePreviousClip || !onRemovePreviousClip}
            onClick={onRemovePreviousClip}>
            <Trash2 size={16} />
          </button>
        </div>

        {/* Add Zoom Block */}
        <div className="tool-group">
          <button
            className={`tool-btn ${isExporting ? 'disabled' : ''}`}
            onClick={() => !isExporting && onAddZoomBlock('manual')}
            title={isExporting ? "Disabled during export" : !canAddZoom ? "Select a recorded section with room for a zoom" : "Add Zoom Block"}
            disabled={isExporting || !canAddZoom}
          >
            <Plus size={16} />
          </button>
          {hasPointerInput && (
            <button className="tool-btn" title="Add automatic zoom at playhead"
              disabled={isExporting || !canAddZoom} onClick={() => onAddZoomBlock('automatic')}>
              <MousePointerClick size={16} />
            </button>
          )}
        </div>

        {/* Snapping Toggle */}
        <div className="tool-group">
          <button
            className={`tool-btn ${snappingEnabled ? 'active' : ''} ${isExporting ? 'disabled' : ''}`}
            onClick={() => !isExporting && setSnappingEnabled(!snappingEnabled)}
            title={isExporting ? "Disabled during export" : "Toggle Snapping (N)"}
            disabled={isExporting}
          >
            <Search size={16} />
          </button>
        </div>

        <div className="tool-group">
          <button
            className="tool-btn"
            onClick={onZoomOut}
            title="Zoom Out (-)"
          >
            <ZoomOut size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={onFitTimeline}
            title="Fit Timeline (0)"
          >
            <RotateCcw size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={onZoomIn}
            title="Zoom In (+)"
          >
            <ZoomIn size={14} />
          </button>
        </div>

        {/* Collapse Toggle */}
        {onToggleCollapse && (
          <div className="tool-group">
            <button
              className="tool-btn"
              onClick={onToggleCollapse}
              title="Collapse Timeline"
            >
              <Maximize2 size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default TimelineHeader;

import MasksTab from './properties/MasksTab';
import CaptionsTab from "./properties/CaptionsTab";
import ShortcutsTab from "./properties/ShortcutsTab";
import React, { useState, useEffect } from 'react';
import {
  Volume2,
  MousePointer,
  Sparkles,
  Monitor,
  Target,
  Film,
  Keyboard,
  Captions,
  Scan
} from 'lucide-react';
import CursorSettingsPanel from './CursorSettingsPanel';
import { ZoomTab, ClipsTab, BackgroundTab, MotionTab, AudioTab, type TabType } from './properties';
import '../../styles/dracula-theme.css';
import '../../styles/properties-panel.css';
import '../../styles/properties-panel-clips-export.css';

interface PropertiesPanelProps {
  audioImportRevision?: number;
  onShowMouseOverlay?: (show: boolean) => void;
  showMouseOverlay?: boolean;
  isExporting?: boolean;
}

const PropertiesPanel: React.FC<PropertiesPanelProps> = ({
  audioImportRevision = 0,
  onShowMouseOverlay,
  showMouseOverlay = true,
  isExporting = false
}) => {
  const [activeTab, setActiveTab] = useState<TabType>('zoom');
  useEffect(()=>{if(audioImportRevision>0)setActiveTab('audio');},[audioImportRevision]);

  useEffect(() => {
    const handleKeyPress = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey) {
        const keyMap: Record<string, TabType> = {
          '1': 'zoom',
          '2': 'clips',
          '3': 'background',
          '4': 'cursor',
          '5': 'motion',
          '6': 'audio',
          '7': 'shortcuts',
          '8': 'captions',
          '9': 'masks'
        };

        if (keyMap[e.key]) {
          e.preventDefault();
          setActiveTab(keyMap[e.key]);
        }
      }
    };

    document.addEventListener('keydown', handleKeyPress);
    return () => document.removeEventListener('keydown', handleKeyPress);
  }, []);

  const tabs = [
    { id: 'zoom', name: 'Zoom', icon: Target, description: 'Automatic and manual framing' },
    { id: 'clips', name: 'Clips', icon: Film, description: 'Clip speed & timing' },
    { id: 'background', name: 'Background', icon: Monitor, description: 'Canvas and export' },
    { id: 'cursor', name: 'Cursor', icon: MousePointer, description: 'Cursor style & behavior' },
    { id: 'motion', name: 'Motion', icon: Sparkles, description: 'Animation & easing' },
    { id: 'audio', name: 'Audio', icon: Volume2, description: 'Audio processing' },
    { id: 'masks', name: 'Masks', icon: Scan, description: 'Cover sensitive areas & highlight details' },
    { id: 'captions', name: 'Captions', icon: Captions, description: 'Transcript appearance & motion' },
    { id: 'shortcuts', name: 'Shortcuts', icon: Keyboard, description: 'Recorded keyboard shortcuts' }
  ];

  const renderCursorTab = () => (
    <CursorSettingsPanel
      showMouseOverlay={showMouseOverlay}
      onShowMouseOverlay={onShowMouseOverlay}
      isExporting={isExporting}
    />
  );

  const renderTabContent = () => {
    switch (activeTab) {
      case 'zoom':
        return <ZoomTab isExporting={isExporting} />;
      case 'clips':
        return <ClipsTab isExporting={isExporting} />;
      case 'background':
        return <BackgroundTab isExporting={isExporting} />;
      case 'cursor':
        return renderCursorTab();
      case 'motion':
        return <MotionTab isExporting={isExporting} />;
      case 'masks':
        return <MasksTab isExporting={isExporting} />;
      case 'captions':
        return <CaptionsTab isExporting={isExporting} />;
      case 'shortcuts':
        return <ShortcutsTab isExporting={isExporting} />;
      case 'audio':
        return <AudioTab isExporting={isExporting} />;
      default:
        return null;
    }
  };

  return (
    <div className="properties-panel">
      <div className="panel-main">
        <div className="panel-header">
          <h2 className="panel-title">
            {tabs.find(tab => tab.id === activeTab)?.name || 'Settings'}
          </h2>
          <p className="panel-description">
            {tabs.find(tab => tab.id === activeTab)?.description || ''}
          </p>
        </div>

        <div className="panel-content editor-scrollbar">
          {renderTabContent()}
        </div>
      </div>

      <div className="panel-sidebar">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              className={`sidebar-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id as TabType)}
              title={`${tab.name} - ${tab.description}`}
            >
              <Icon size={18} />
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default React.memo(PropertiesPanel);

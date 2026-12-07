import {
  Brain,
  Eye,
  Languages,
  Layers,
  Mic,
  Moon,
  RefreshCw,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DarkModeToggle } from '@/shared/ui';
import { LanguageSelector } from '@/modules/i18n';
import { SETTING_ROW_CLASS } from '@/shared/constants';
import { setToolTraceMode, useNewUiMode, useToolTraceMode } from '@/shared/newUiMode';
import type { ToolTraceMode } from '@/shared/newUiMode';
import { isCodeyPortalSso } from '@/shared/utils';
import type { PreferenceToggleKey, QuickSettingsPreferences } from '@/shared/types';
import QuickSettingsSection from '@/modules/quick-settings-panel/QuickSettingsSection';
import QuickSettingsToggleRow from '@/modules/quick-settings-panel/QuickSettingsToggleRow';

/** Declarative description of one quick settings toggle row - its preference key, translation key and icon - so the rows can be rendered from a list instead of hand-written. */
type PreferenceToggleItem = {
  key: PreferenceToggleKey;
  labelKey: string;
  icon: LucideIcon;
};

const TOOL_DISPLAY_TOGGLES: PreferenceToggleItem[] = [
  {
    key: 'showRawParameters',
    labelKey: 'quickSettings.showRawParameters',
    icon: Eye,
  },
  {
    key: 'showThinking',
    labelKey: 'quickSettings.showThinking',
    icon: Brain,
  },
];

const INPUT_SETTING_TOGGLES: PreferenceToggleItem[] = [
  {
    key: 'sendByCtrlEnter',
    labelKey: 'quickSettings.sendByCtrlEnter',
    icon: Languages,
  },
  {
    key: 'voiceEnabled',
    labelKey: 'quickSettings.voiceEnabled',
    icon: Mic,
  },
];

const ACTION_ROW_CLASS = `${SETTING_ROW_CLASS} w-full cursor-pointer text-left disabled:cursor-not-allowed disabled:opacity-50`;

type QuickSettingsContentProps = {
  isDarkMode: boolean;
  preferences: QuickSettingsPreferences;
  onPreferenceChange: (key: PreferenceToggleKey, value: boolean) => void;
  hasActiveSession?: boolean;
  isRefreshingSession?: boolean;
  onRefreshSession?: () => void;
};

/** Rendered by QuickSettingsPanelView to show the drawer's session actions, appearance, tool display and input preference rows. */
export default function QuickSettingsContent({
  isDarkMode,
  preferences,
  onPreferenceChange,
  hasActiveSession = false,
  isRefreshingSession = false,
  onRefreshSession,
}: QuickSettingsContentProps) {
  const { t, i18n } = useTranslation('settings');
  const newUi = useNewUiMode();
  const traceMode = useToolTraceMode();
  const isZh = (i18n?.language || '').toLowerCase().startsWith('zh');
  const managedVoice = isCodeyPortalSso();
  const inputSettingToggles = managedVoice || preferences.voiceEnabled
    ? INPUT_SETTING_TOGGLES
    : INPUT_SETTING_TOGGLES.filter(({ key }) => key !== 'voiceEnabled');

  const traceModeOptions: Array<{ value: ToolTraceMode; label: string }> = isZh
    ? [
        { value: 'collapsed', label: '折叠' },
        { value: 'changes', label: '仅变更' },
        { value: 'expanded', label: '展开' },
      ]
    : [
        { value: 'collapsed', label: 'Folded' },
        { value: 'changes', label: 'Edits' },
        { value: 'expanded', label: 'Expanded' },
      ];

  const renderToggleRows = (items: PreferenceToggleItem[]) => (
    items.map(({ key, labelKey, icon }) => (
      <QuickSettingsToggleRow
        key={key}
        label={t(managedVoice && key === 'voiceEnabled' ? 'voiceSettings.enableInput' : labelKey)}
        icon={icon}
        checked={preferences[key]}
        onCheckedChange={(value) => onPreferenceChange(key, value)}
      />
    ))
  );

  return (
    <div className="flex-1 space-y-6 overflow-y-auto overflow-x-hidden bg-background p-4">
      {onRefreshSession && (
        <QuickSettingsSection title={t('quickSettings.sections.session')}>
          <button
            type="button"
            onClick={onRefreshSession}
            disabled={!hasActiveSession || isRefreshingSession}
            aria-busy={isRefreshingSession}
            title={hasActiveSession ? t('quickSettings.refreshSession') : t('quickSettings.noActiveSession')}
            className={ACTION_ROW_CLASS}
          >
            <span className="flex items-center gap-2 text-sm text-foreground">
              <RefreshCw
                className={`h-4 w-4 text-muted-foreground ${isRefreshingSession ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {isRefreshingSession
                ? t('quickSettings.refreshingSession')
                : t('quickSettings.refreshSession')}
            </span>
          </button>
        </QuickSettingsSection>
      )}

      <QuickSettingsSection title={t('quickSettings.sections.appearance')}>
        <div className={SETTING_ROW_CLASS}>
          <span className="flex items-center gap-2 text-sm text-foreground">
            {isDarkMode ? (
              <Moon className="h-4 w-4 text-muted-foreground" />
            ) : (
              <Sun className="h-4 w-4 text-muted-foreground" />
            )}
            {t('quickSettings.darkMode')}
          </span>
          <DarkModeToggle />
        </div>
        <LanguageSelector compact />
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.toolDisplay')}>
        {newUi && (
          <div className="codey-qs-trace-row" data-slot="qs-trace-mode">
            <div className="flex items-center gap-2 text-sm text-foreground">
              <Layers className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <span>{isZh ? '执行过程' : 'Tool trace'}</span>
            </div>
            <div className="codey-qs-segmented" role="group" aria-label={isZh ? '执行过程显示方式' : 'Tool trace display mode'}>
              {traceModeOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={traceMode === option.value}
                  onClick={() => setToolTraceMode(option.value)}
                  className={`codey-qs-seg-btn ${traceMode === option.value ? 'is-active' : ''}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {renderToggleRows(TOOL_DISPLAY_TOGGLES)}
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.inputSettings')}>
        {renderToggleRows(inputSettingToggles)}
        <p className="ml-3 text-xs text-muted-foreground">
          {t('quickSettings.sendByCtrlEnterDescription')}
        </p>
      </QuickSettingsSection>
    </div>
  );
}

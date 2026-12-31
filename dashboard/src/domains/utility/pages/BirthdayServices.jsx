import React from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../../core/components/PermissionGuard.jsx';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';

const TIMEZONE_OPTIONS = [
  'Asia/Ho_Chi_Minh',
  'Asia/Bangkok',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Asia/Seoul',
  'UTC',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];

const DEFAULT_BIRTHDAY_CONFIG = {
  enabled: false,
  channelId: '',
  roleId: '',
  timezone: 'Asia/Ho_Chi_Minh',
  announceHour: 8,
  announceMinute: 0,
  messageTemplate: 'Happy birthday {user}! Wishing you a joyful year turning {age} in {server}!',
  messageTemplateNoAge: 'Happy birthday {user}! Wishing you a joyful birthday in {server}!',
};

export default function BirthdayServicesPage() {
  const { config, configLoading, updateConfig, guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const { t } = useLanguage();

  if (configLoading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LOADING BIRTHDAY MODULE...")}
      </div>
    );
  }

  const channels = guildData?.channels ?? [];
  const textChannels = channels.filter(c => Number(c.type) === 0 || Number(c.type) === 5);
  const roles = guildData?.roles ?? [];
  const assignableRoles = roles.filter(r => !r.managed && r.id !== selectedGuild?.id);

  const birthday = { ...DEFAULT_BIRTHDAY_CONFIG, ...(config.birthday ?? {}) };
  const isEnabled = Boolean(birthday.enabled);
  const announceHour = Number.isInteger(Number(birthday.announceHour)) ? Math.max(0, Math.min(23, Number(birthday.announceHour))) : 8;
  const announceMinute = Number.isInteger(Number(birthday.announceMinute)) ? Math.max(0, Math.min(59, Number(birthday.announceMinute))) : 0;
  const announceTimeValue = `${String(announceHour).padStart(2, '0')}:${String(announceMinute).padStart(2, '0')}`;
  const timezone = birthday.timezone || 'Asia/Ho_Chi_Minh';
  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';
  const selectedChannel = textChannels.find(c => c.id === birthday.channelId);
  const selectedRole = assignableRoles.find(r => r.id === birthday.roleId);
  const BIRTHDAY_CMD_TYPES = ['birthday', 'rememberbirthday', 'forgetbirthday', 'nextbirthdays', 'setuserbirthday', 'unsetuserbirthday'];
  const birthdayCmds = (config.core?.commands ?? []).filter(c => BIRTHDAY_CMD_TYPES.includes(c.type));

  const patchBirthday = (partial) => {
    updateConfig({
      birthday: {
        ...birthday,
        ...partial,
      },
    });
  };

  const handleToggle = (checked) => {
    if (checked && !birthday.channelId) {
      const firstChannel = textChannels[0]?.id ?? '';
      if (!firstChannel) return;
      patchBirthday({ enabled: true, channelId: firstChannel });
      return;
    }
    patchBirthday({ enabled: checked });
  };

  const previewWithAge = String(birthday.messageTemplate || DEFAULT_BIRTHDAY_CONFIG.messageTemplate)
    .replace(/\{user\}/g, '@Member')
    .replace(/\{username\}/g, 'Member')
    .replace(/\{age\}/g, '20')
    .replace(/\{server\}/g, selectedGuild?.name || 'Server');

  const previewNoAge = String(birthday.messageTemplateNoAge || DEFAULT_BIRTHDAY_CONFIG.messageTemplateNoAge)
    .replace(/\{user\}/g, '@Member')
    .replace(/\{username\}/g, 'Member')
    .replace(/\{age\}/g, '')
    .replace(/\{server\}/g, selectedGuild?.name || 'Server');

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
      <Workspace>
        <HeaderZone
          title={serverName ? `${serverName} // BIRTHDAY TRACKER` : 'BIRTHDAY TRACKER'}
          subtitle={t("Automated yearly birthday wishes with privacy-safe age settings, leap-year support, and optional temporary birthday roles.")}
        />

        <StatusZone>
          <KpiTile
            label={t("Birthday Module")}
            value={isEnabled ? t('ACTIVE') : t('DISABLED')}
            sub="BIRTHDAY_SCHEDULER"
          />
          <KpiTile
            label={t("Wish Channel")}
            value={selectedChannel ? `#${selectedChannel.name}` : t('NOT_SET')}
            sub="ANNOUNCE_TARGET"
          />
          <KpiTile
            label={t("Birthday Role")}
            value={selectedRole ? `@${selectedRole.name}` : t('NONE')}
            sub="TEMP_ROLE_ONCE_PER_YEAR"
          />
          <KpiTile
            label={t("Daily Wish Time")}
            value={announceTimeValue}
            sub={timezone}
          />
        </StatusZone>

        <div className="grid-12">
          <div className="col-span-6">
            <Panel title={t("BIRTHDAY SCHEDULER CONFIG")} accent>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
                <div>
                  <div style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-1)', fontWeight: 600 }}>
                    {t("ENABLE BIRTHDAY WISHES")}
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                    {t("Sends one wish per member per year. Leap-day birthdays (29/02) are celebrated on 28/02 in non-leap years.")}
                  </div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    className="toggle-switch__input"
                    checked={isEnabled}
                    disabled={!textChannels.length && !isEnabled}
                    onChange={e => handleToggle(e.target.checked)}
                  />
                  <div className="toggle-switch__track">
                    <div className="toggle-switch__thumb" />
                  </div>
                </label>
              </div>

              <div className="form-group" style={{ marginTop: 'var(--space-4)' }}>
                <label className="form-label">{t("Announcement Channel")}</label>
                <select
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  value={birthday.channelId}
                  onChange={e => patchBirthday({ channelId: e.target.value, enabled: e.target.value ? isEnabled : false })}
                >
                  <option value="">{t("— Select a Text Channel —")}</option>
                  {textChannels.map(ch => (
                    <option key={ch.id} value={ch.id}>#{ch.name}</option>
                  ))}
                </select>
              </div>

              <div className="form-group" style={{ marginTop: 'var(--space-3)' }}>
                <label className="form-label">{t("Optional Birthday Role")}</label>
                <select
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  value={birthday.roleId}
                  onChange={e => patchBirthday({ roleId: e.target.value })}
                >
                  <option value="">{t("— No Birthday Role —")}</option>
                  {assignableRoles.map(role => (
                    <option key={role.id} value={role.id}>@{role.name}</option>
                  ))}
                </select>
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)' }}>
                  {t("Assigned at most once per year per member and automatically removed after the day ends (only roles assigned by the bot are removed).")}
                </div>
              </div>
            </Panel>
          </div>

          <div className="col-span-6">
            <Panel title={t("TIMEZONE & SCHEDULE")} accent>
              <div className="form-group">
                <label className="form-label">{t("Server Timezone")}</label>
                <select
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  value={TIMEZONE_OPTIONS.includes(timezone) ? timezone : 'Asia/Ho_Chi_Minh'}
                  onChange={e => patchBirthday({ timezone: e.target.value })}
                >
                  {TIMEZONE_OPTIONS.map(tz => (
                    <option key={tz} value={tz}>{tz}</option>
                  ))}
                </select>
              </div>

              <div className="form-group" style={{ marginTop: 'var(--space-3)' }}>
                <label className="form-label" htmlFor="birthday-announce-time">{t("Daily Announcement Time")}</label>
                <input
                  id="birthday-announce-time"
                  type="time"
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                  value={announceTimeValue}
                  onChange={e => {
                    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(e.target.value);
                    if (m) patchBirthday({ announceHour: Number(m[1]), announceMinute: Number(m[2]) });
                  }}
                />
              </div>

              <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', marginTop: 'var(--space-3)', lineHeight: 1.5 }}>
                &gt;&gt;&gt; {t("Mentions are strictly restricted to the birthday member only (@everyone, @here, and roles are never pinged).")}
              </div>
              <div style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', marginTop: 'var(--space-2)', lineHeight: 1.5 }}>
                &gt;&gt;&gt; {t("Privacy: birth years can only be entered via ephemeral /birthday set and stay hidden unless the member enables show_year.")}
              </div>
            </Panel>
          </div>

          <div className="col-span-12" style={{ marginTop: 'var(--space-5)' }}>
            <Panel title={t("MESSAGE TEMPLATES")} accent>
              <div className="form-group">
                <label className="form-label">{t("Template (Age Visible)")}</label>
                <textarea
                  className="form-input"
                  rows={2}
                  maxLength={1000}
                  value={birthday.messageTemplate}
                  onChange={e => patchBirthday({ messageTemplate: e.target.value })}
                />
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)', fontFamily: 'var(--font-mono)' }}>
                  {t("Variables")}: {'{user}'}, {'{username}'}, {'{age}'}, {'{server}'} — {t("Preview")}: {previewWithAge}
                </div>
              </div>

              <div className="form-group" style={{ marginTop: 'var(--space-4)' }}>
                <label className="form-label">{t("Template (Age Hidden)")}</label>
                <textarea
                  className="form-input"
                  rows={2}
                  maxLength={1000}
                  value={birthday.messageTemplateNoAge}
                  onChange={e => patchBirthday({ messageTemplateNoAge: e.target.value })}
                />
                <div style={{ fontSize: '11px', color: 'var(--text-3)', marginTop: 'var(--space-1)', fontFamily: 'var(--font-mono)' }}>
                  {t("Variables")}: {'{user}'}, {'{username}'}, {'{server}'} — {t("Preview")}: {previewNoAge}
                </div>
              </div>
            </Panel>
          </div>

          {birthdayCmds.length > 0 && (
            <div className="col-span-12" style={{ marginTop: 'var(--space-5)' }}>
              <Panel title={t("BIRTHDAY COMMAND ROUTING")} accent>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                  {birthdayCmds.map(c => (
                    <CommandConfigRow
                      key={c.type}
                      cmd={c}
                      roles={roles}
                      displayPrefix={config.prefix || '/'}
                      onUpdate={updatedCmd => {
                        const currentList = config.core?.commands ?? [];
                        const updatedList = currentList.map(x => x.type === c.type ? updatedCmd : x);
                        updateConfig({ core: { ...(config.core ?? {}), commands: updatedList } });
                      }}
                    />
                  ))}
                </div>
              </Panel>
            </div>
          )}
        </div>
      </Workspace>
    </PermissionGuard>
  );
}

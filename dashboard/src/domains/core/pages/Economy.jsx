import React, { useState, useCallback, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import DataSlab from '../../../shared/primitives/DataSlab.jsx';
import MasonryGrid from '../../../shared/primitives/MasonryGrid.jsx';
import { useEconomy } from '../hooks/useEconomy.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { Coins, Award, CalendarCheck, Joystick, ShoppingBag, Plus, Trash2 } from 'lucide-react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import CommandConfigRow from '../../../shared/components/CommandConfigRow.jsx';
import PermissionGuard from '../components/PermissionGuard.jsx';

const UTC_OFFSETS = [
  { label: 'UTC-12', value: -720 },
  { label: 'UTC-11', value: -660 },
  { label: 'UTC-10', value: -600 },
  { label: 'UTC-9',  value: -540 },
  { label: 'UTC-8 (PST)', value: -480 },
  { label: 'UTC-7 (MST)', value: -420 },
  { label: 'UTC-6 (CST)', value: -360 },
  { label: 'UTC-5 (EST)', value: -300 },
  { label: 'UTC-4', value: -240 },
  { label: 'UTC-3', value: -180 },
  { label: 'UTC-2', value: -120 },
  { label: 'UTC-1', value: -60  },
  { label: 'UTC+0', value: 0    },
  { label: 'UTC+1', value: 60   },
  { label: 'UTC+2', value: 120  },
  { label: 'UTC+3', value: 180  },
  { label: 'UTC+4', value: 240  },
  { label: 'UTC+5', value: 300  },
  { label: 'UTC+5:30', value: 330 },
  { label: 'UTC+6', value: 360 },
  { label: 'UTC+7 (WIB/ICT)', value: 420 },
  { label: 'UTC+8 (SGT/PHT)', value: 480 },
  { label: 'UTC+9 (JST/KST)', value: 540 },
  { label: 'UTC+9:30', value: 570 },
  { label: 'UTC+10', value: 600 },
  { label: 'UTC+11', value: 660 },
  { label: 'UTC+12', value: 720 },
  { label: 'UTC+13', value: 780 },
  { label: 'UTC+14', value: 840 },
];

function CurrencyRow({ prefix, defaultName, defaultIcon, config, updateConfig }) {
  const nameKey = `${prefix}Name`;
  const iconKey = `${prefix}Icon`;
  const { t } = useLanguage();

  return (
    <div className="currency-row" style={{
      alignItems: 'center',
      padding: 'var(--space-3) 0',
      borderBottom: '1px solid var(--border)'
    }}>
      <div style={{
        width: '32px',
        height: '32px',
        border: '1px solid var(--border-strong)',
        backgroundColor: 'var(--surface-2)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '14px'
      }}>
        {config[iconKey] || defaultIcon}
      </div>
      
      <div className="form-group">
        <label className="form-label" style={{ fontSize: '10px' }}>{t("Name Token")}</label>
        <input
          className="form-input"
          style={{ fontSize: '12px' }}
          value={config[nameKey] ?? ''}
          placeholder={defaultName}
          onChange={e => updateConfig({ [nameKey]: e.target.value })}
        />
      </div>

      <div className="form-group">
        <label className="form-label" style={{ fontSize: '10px' }}>{t("Emoji Code")}</label>
        <input
          className="form-input"
          style={{ fontSize: '12px' }}
          value={config[iconKey] ?? ''}
          placeholder={defaultIcon}
          onChange={e => updateConfig({ [iconKey]: e.target.value })}
        />
      </div>
    </div>
  );
}

function CasinoGameRow({ title, prefix, config, handleBetChange, updateConfig, economyEnabled }) {
  const enabledKey = `${prefix}Enabled`;
  const minKey = `${prefix}MinBet`;
  const maxKey = `${prefix}MaxBet`;
  const enabled = (config[enabledKey] ?? false) && economyEnabled;
  const isToggled = config[enabledKey] ?? false;
  const { t } = useLanguage();

  return (
    <div className="casino-row" style={{
      alignItems: 'center',
      padding: 'var(--space-3) 0',
      borderBottom: '1px solid var(--border)',
      opacity: enabled ? 1 : 0.4
    }}>
      <span style={{ fontSize: '13px', fontWeight: 'bold', fontFamily: 'var(--font-mono)' }}>
        {t(title).toUpperCase()}
      </span>

      <div className="form-group">
        <label className="form-label" style={{ fontSize: '10px' }}>{t("Min Bet")}</label>
        <input
          type="number"
          className="form-input"
          style={{ fontSize: '12px', textAlign: 'right', fontFamily: 'var(--font-mono)' }}
          disabled={!enabled}
          value={config[minKey] ?? 10}
          onChange={e => handleBetChange(prefix, 'MinBet', e.target.value)}
        />
      </div>

      <div className="form-group">
        <label className="form-label" style={{ fontSize: '10px' }}>{t("Max Bet")}</label>
        <input
          type="number"
          className="form-input"
          style={{ fontSize: '12px', textAlign: 'right', fontFamily: 'var(--font-mono)' }}
          disabled={!enabled}
          value={config[maxKey] ?? 10000}
          onChange={e => handleBetChange(prefix, 'MaxBet', e.target.value)}
        />
      </div>

      <label className="toggle-switch" style={{ marginTop: 'var(--space-4)' }}>
        <input
          type="checkbox"
          className="toggle-switch__input"
          disabled={!economyEnabled}
          checked={isToggled}
          onChange={e => updateConfig({ [enabledKey]: e.target.checked })}
        />
        <div className="toggle-switch__track">
          <div className="toggle-switch__thumb" />
        </div>
      </label>
    </div>
  );
}

const ECONOMY_RULES = [
  {
    when: (ctx) => ctx.isLeveling,
    move: 'currency',
    before: 'betting'
  }
];

export default function EconomyPage() {
  const location = useLocation();
  const highlight = location.state?.highlight;
  const { config, loading, updateConfig, handleBetChange } = useEconomy();
  const { guildData, selectedGuild, userRole, userRoleLoading } = useGuild();
  const { t } = useLanguage();
  const [localLevelsEnabled, setLocalLevelsEnabled] = useState(null);
  const [newShopName, setNewShopName] = useState('');
  const [newShopRoleId, setNewShopRoleId] = useState('');
  const [newShopPrice, setNewShopPrice] = useState(500);
  const [newShopCurrency, setNewShopCurrency] = useState('silver');
  const [newShopDesc, setNewShopDesc] = useState('');
  const [newRewardLevel, setNewRewardLevel] = useState(5);
  const [newRewardRoleId, setNewRewardRoleId] = useState('');

  const isEnabled = config?.economyEnabled ?? false;
  const isLeveling = localLevelsEnabled !== null 
    ? localLevelsEnabled 
    : (config?.levelsEnabled ?? config?.levels?.enabled ?? false);
  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  useEffect(() => {
    setLocalLevelsEnabled(null);
  }, [selectedGuild?.id]);

  useEffect(() => {
    if (config && localLevelsEnabled === null) {
      setLocalLevelsEnabled(config.levelsEnabled ?? config.levels?.enabled ?? false);
    }
  }, [config, localLevelsEnabled]);

  const handleToggleLevels = useCallback((checked) => {
    setLocalLevelsEnabled(checked);
    updateConfig({ 
      levelsEnabled: checked,
      levels: { ...(config?.levels ?? {}), enabled: checked }
    });
  }, [updateConfig, config?.levels]);

  const customEconomyPlacement = useCallback((orderedItems, ctx) => {
    const { activeCols, itemWidthPx, gap, getMeasuredHeight, ruleContext } = ctx;
    const isLevelingActive = ruleContext?.isLeveling ?? isLeveling;

    if (activeCols < 2) {
      const colHeights = [0];
      const positions = {};
      orderedItems.forEach(({ key, idx }) => {
        const measuredH = getMeasuredHeight(key, idx);
        positions[key] = { leftPx: 0, topPx: colHeights[0], widthPx: itemWidthPx };
        colHeights[0] += measuredH + gap;
      });
      return { positions, containerHeight: Math.max(...colHeights, 0) };
    }

    const colHeights = [0, 0];
    const positions = {};

    orderedItems.forEach(({ key, idx }) => {
      const measuredH = getMeasuredHeight(key, idx);
      const isBetting = key === 'betting' || String(key).includes('betting');
      const isCurrency = key === 'currency' || String(key).includes('currency');

      let targetCol = 0;
      if (isBetting) {
        targetCol = 1;
      } else if (isCurrency) {
        targetCol = isLevelingActive ? 1 : 0;
      } else {
        targetCol = 0;
      }

      let leftPx = targetCol * (itemWidthPx + gap);
      let topPx = colHeights[targetCol];

      if (isLevelingActive && isCurrency) {
        // Force currency to top of Column 1
        topPx = 0;
      } else if (isLevelingActive && isBetting) {
        // Force betting below currency in Column 1
        const currencyH = getMeasuredHeight('currency', 2) || 240;
        topPx = currencyH + gap;
      }

      positions[key] = { leftPx, topPx, widthPx: itemWidthPx };
      colHeights[targetCol] = Math.max(colHeights[targetCol], topPx + measuredH + gap);
    });

    return { positions, containerHeight: Math.max(...colHeights, 0) };
  }, [isLeveling]);

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LOADING FINANCIAL MODULES...")}
      </div>
    );
  }

  return (
    <PermissionGuard role={userRole} loading={userRoleLoading} allowed={['owner', 'admin']}>
      <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // FINANCIAL LEDGER OPERATIONS` : 'FINANCIAL LEDGER OPERATIONS'}
        subtitle={t("Manage virtual currency balances, reward distributions pipelines, and casino module configurations.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Ledger Module Status")} 
          value={isEnabled ? t('NOMINAL') : t('OFFLINE')} 
          sub="ECONOMY_SYSTEM_STATE"
        />
        <KpiTile 
          label={t("Silver Reserves Unit")} 
          value={config.currencySilverIcon || '🥈'} 
          sub={config.currencySilverName ? config.currencySilverName.toUpperCase() : 'SILVER'}
        />
        <KpiTile 
          label={t("Gold Reserves Unit")} 
          value={config.currencyGoldIcon || '🥇'} 
          sub={config.currencyGoldName ? config.currencyGoldName.toUpperCase() : 'GOLD'}
        />
        <KpiTile 
          label={t("XP Leveling pipeline")} 
          value={isLeveling ? t('ACTIVE') : t('INACTIVE')} 
          sub="XP_PER_MESSAGE_CALC"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <MasonryGrid
        cols={2}
        gap={20}
        minColWidth={250}
        rules={ECONOMY_RULES}
        ruleContext={{ isLeveling }}
        placementEngine={customEconomyPlacement}
      >
        {/* Panel 1: Core Toggles & Currencies */}
        <Panel key="ledger" id="ledger" title={t("LEDGER STATE CONTROL")} accent className={highlight === 'ledger' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)' }}>
              {t("GLOBAL FINANCIAL SYSTEM")}
            </span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                className="toggle-switch__input"
                checked={isEnabled}
                onChange={e => updateConfig({ economyEnabled: e.target.checked })}
              />
              <div className="toggle-switch__track">
                <div className="toggle-switch__thumb" />
              </div>
            </label>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', opacity: isEnabled ? 1 : 0.4 }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)' }}>
              {t("XP PIPELINE ACCRUAL")}
            </span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                className="toggle-switch__input"
                disabled={!isEnabled}
                checked={Boolean(isLeveling)}
                onChange={e => handleToggleLevels(e.target.checked)}
              />
              <div className="toggle-switch__track">
                <div className="toggle-switch__thumb" />
              </div>
            </label>
          </div>

          {isLeveling && (
            <div style={{ animation: 'fade-in 0.15s ease-out', display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', marginTop: 'var(--space-3)', borderTop: '1px dashed var(--border)', paddingTop: 'var(--space-3)' }}>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label">{t("Accrual coefficient (XP/msg)")}</label>
                <input
                  type="number"
                  className="form-input"
                  value={config.xpPerMessage ?? 5}
                  onChange={e => updateConfig({ xpPerMessage: Math.max(1, Number(e.target.value)) })}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 'var(--space-1)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)' }}>
                  {t("CONGRATULATE ON LEVEL UP")}
                </span>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    className="toggle-switch__input"
                    checked={config.levelUpAnnouncementEnabled ?? true}
                    onChange={e => updateConfig({ levelUpAnnouncementEnabled: e.target.checked })}
                  />
                  <div className="toggle-switch__track">
                    <div className="toggle-switch__thumb" />
                  </div>
                </label>
              </div>

              {(config.levelUpAnnouncementEnabled ?? true) && (
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">{t("Level-up announcement channel")}</label>
                  <select
                    className="form-select"
                    value={config.levelUpAnnouncementChannelId ?? ''}
                    onChange={e => updateConfig({ levelUpAnnouncementChannelId: e.target.value })}
                  >
                    <option value="">{t("Default (Current Channel)")}</option>
                    {(guildData?.channels ?? [])
                      .filter(c => c.type === 0 || c.type === 5)
                      .map(c => (
                        <option key={c.id} value={c.id}>
                          #{c.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <div className="levels-config-grid">
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">{t("Base XP")}</label>
                  <input
                    type="number"
                    className="form-input"
                    value={config.xpBase ?? 100}
                    onChange={e => updateConfig({ xpBase: Math.max(1, Number(e.target.value)) })}
                  />
                </div>
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">{t("XP Exponent")}</label>
                  <input
                    type="number"
                    step="0.1"
                    className="form-input"
                    value={config.xpExponent ?? 2.0}
                    onChange={e => updateConfig({ xpExponent: Math.max(0.5, Number(e.target.value)) })}
                  />
                </div>
              </div>

              <div style={{
                backgroundColor: 'var(--surface-1)',
                border: '1px solid var(--border)',
                padding: 'var(--space-3)',
                fontSize: '11px',
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-3)'
              }}>
                <div style={{ fontWeight: 'bold', marginBottom: 'var(--space-1.5)', color: 'var(--text-2)' }}>
                  {t("Level Milestones Preview")}
                </div>
                <div className="milestones-grid">
                  {[1, 2, 3, 4, 5].map(lvl => {
                    const base = config.xpBase ?? 100;
                    const exp = config.xpExponent ?? 2.0;
                    const requiredXp = Math.round(base * Math.pow(lvl, exp));
                    return (
                      <div key={lvl} style={{ backgroundColor: 'var(--surface-2)', padding: 'var(--space-1.5) 0', border: '1px solid var(--border-strong)' }}>
                        <span style={{ color: 'var(--accent)', fontWeight: 'bold' }}>Lvl {lvl}</span>
                        <div style={{ fontSize: '10px', marginTop: '4px' }}>{requiredXp} XP</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </Panel>

        {/* Panel 2: Rewards Claims & Betting Limits */}
        <Panel key="daily" id="daily" title={t("DAILY REWARDS DISTRIBUTOR")} accent className={highlight === 'daily' ? 'flash-target' : ''} style={{ opacity: isEnabled ? 1 : 0.4 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-2)' }}>
              {t("REWARDS DISPENSATION")}
            </span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                className="toggle-switch__input"
                disabled={!isEnabled}
                checked={config.dailyEnabled ?? false}
                onChange={e => updateConfig({ dailyEnabled: e.target.checked })}
              />
              <div className="toggle-switch__track">
                <div className="toggle-switch__thumb" />
              </div>
            </label>
          </div>

          <div className="daily-rewards-amounts-grid">
            <div className="form-group">
              <label className="form-label">{t("Silver amt")}</label>
              <input
                type="number"
                className="form-input"
                disabled={!isEnabled}
                style={{ fontFamily: 'var(--font-mono)' }}
                value={config.dailySilverAmount ?? 100}
                onChange={e => updateConfig({ dailySilverAmount: Number(e.target.value) })}
              />
            </div>
            <div className="form-group">
              <label className="form-label">{t("Gold amt")}</label>
              <input
                type="number"
                className="form-input"
                disabled={!isEnabled}
                style={{ fontFamily: 'var(--font-mono)' }}
                value={config.dailyGoldAmount ?? 10}
                onChange={e => updateConfig({ dailyGoldAmount: Number(e.target.value) })}
              />
            </div>
            <div className="form-group">
              <label className="form-label">{t("Diamond amt")}</label>
              <input
                type="number"
                className="form-input"
                disabled={!isEnabled}
                style={{ fontFamily: 'var(--font-mono)' }}
                value={config.dailyDiamondAmount ?? 1}
                onChange={e => updateConfig({ dailyDiamondAmount: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="daily-rewards-meta-grid">
            <div className="form-group">
              <label className="form-label">{t("Cooldown (Hours)")}</label>
              <input
                type="number"
                className="form-input"
                disabled={!isEnabled}
                style={{ fontFamily: 'var(--font-mono)' }}
                value={config.dailyCooldownHours ?? 24}
                onChange={e => updateConfig({ dailyCooldownHours: Number(e.target.value) })}
              />
            </div>
            <div className="form-group">
              <label className="form-label">{t("Reset UTC offset")}</label>
              <select
                className="form-select"
                disabled={!isEnabled}
                value={config.dailyResetUtcOffset ?? 0}
                onChange={e => updateConfig({ dailyResetUtcOffset: Number(e.target.value) })}
              >
                {UTC_OFFSETS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
        </Panel>

        {/* Panel 3: Currency Registry */}
        <Panel key="currency" id="currency" title={t("CURRENCY REGISTRY DATABASE")} accent className={highlight === 'currency' ? 'flash-target' : ''}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            <CurrencyRow 
              prefix="currencySilver" 
              defaultName="Silver" 
              defaultIcon="🥈" 
              config={config} 
              updateConfig={updateConfig} 
            />
            <CurrencyRow 
              prefix="currencyGold" 
              defaultName="Gold" 
              defaultIcon="🥇" 
              config={config} 
              updateConfig={updateConfig} 
            />
            <CurrencyRow 
              prefix="currencyDiamond" 
              defaultName="Diamond" 
              defaultIcon="💎" 
              config={config} 
              updateConfig={updateConfig} 
            />
          </div>
        </Panel>

        {/* Panel 4: Betting Suite */}
        <Panel key="betting" id="betting" title={t("BETTING REGULATION SYSTEM")} accent className={highlight === 'games' ? 'flash-target' : ''} style={{ opacity: isEnabled ? 1 : 0.4 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            <CasinoGameRow 
              title="Blackjack Module" 
              prefix="blackjack" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
            <CasinoGameRow 
              title="Poker Module" 
              prefix="poker" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
            <CasinoGameRow 
              title="Coinflip Module" 
              prefix="coinflip" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
            <CasinoGameRow 
              title="Dice Module" 
              prefix="dice" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
            <CasinoGameRow 
              title="Slots Module" 
              prefix="slots" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
            <CasinoGameRow 
              title="Tai Xiu Module" 
              prefix="taixiu" 
              config={config} 
              handleBetChange={handleBetChange} 
              updateConfig={updateConfig} 
              economyEnabled={isEnabled}
            />
          </div>
        </Panel>
      </MasonryGrid>

      {/* Role Shop & Level Role Rewards Panels (Full Width) */}
      <div className="grid-12" style={{ marginTop: 'var(--space-5)', gap: 'var(--space-5)' }}>
        <div className="col-span-12">
          <Panel
            title={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <ShoppingBag size={14} /> {t('ROLE SHOP INVENTORY')} (/shop)
              </span>
            }
            accent
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--space-3)', marginBottom: 'var(--space-4)' }}>
              <div className="form-group">
                <label className="form-label">{t("Item Name")}</label>
                <input
                  className="form-input"
                  placeholder={t("VIP Member")}
                  value={newShopName}
                  onChange={e => setNewShopName(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t("Reward Role")}</label>
                <select
                  className="form-select"
                  value={newShopRoleId}
                  onChange={e => setNewShopRoleId(e.target.value)}
                >
                  <option value="">{t("-- Select Role --")}</option>
                  {(guildData?.roles ?? []).filter(r => r.id !== selectedGuild?.id && !r.managed).map(r => (
                    <option key={r.id} value={r.id}>@{r.name}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">{t("Price")}</label>
                <input
                  type="number"
                  min={1}
                  max={10000000}
                  className="form-input"
                  value={newShopPrice}
                  onChange={e => setNewShopPrice(Number(e.target.value))}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t("Currency")}</label>
                <select
                  className="form-select"
                  value={newShopCurrency}
                  onChange={e => setNewShopCurrency(e.target.value)}
                >
                  <option value="silver">{config.currencySilverName || t('Silver')}</option>
                  <option value="gold">{config.currencyGoldName || t('Gold')}</option>
                  <option value="diamond">{config.currencyDiamondName || t('Diamond')}</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">{t("Description (Optional)")}</label>
                <input
                  className="form-input"
                  placeholder={t("Unlock VIP name color")}
                  value={newShopDesc}
                  onChange={e => setNewShopDesc(e.target.value)}
                />
              </div>
              <div className="form-group" style={{ display: 'flex', alignItems: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!newShopRoleId || !Number.isInteger(Number(newShopPrice)) || Number(newShopPrice) < 1 || (config.shopItems?.length ?? 0) >= 25}
                  onClick={() => {
                    const roleObj = (guildData?.roles ?? []).find(r => r.id === newShopRoleId);
                    const next = [
                      ...(config.shopItems ?? []),
                      {
                        id: `shop_${Date.now().toString(36)}`,
                        roleId: newShopRoleId,
                        name: (newShopName || roleObj?.name || 'Role Item').trim().slice(0, 60),
                        price: Math.max(1, Math.round(Number(newShopPrice) || 1)),
                        currency: newShopCurrency,
                        description: newShopDesc.trim().slice(0, 160),
                        enabled: true,
                      },
                    ];
                    updateConfig({ shopItems: next });
                    setNewShopName('');
                    setNewShopDesc('');
                  }}
                >
                  <Plus size={14} /> {t("Add Role")}
                </button>
              </div>
            </div>

            {(config.shopItems ?? []).length === 0 ? (
              <div style={{ fontSize: '12px', color: 'var(--text-3)' }}>{t("No items configured in Role Shop yet.")}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                {(config.shopItems ?? []).map((item, idx) => {
                  const roleObj = (guildData?.roles ?? []).find(r => r.id === item.roleId);
                  return (
                    <div
                      key={item.id || `${item.roleId}-${idx}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: 'var(--space-2) var(--space-3)',
                        backgroundColor: 'var(--surface-2)',
                        border: '1px solid var(--border)',
                        gap: 'var(--space-3)'
                      }}
                    >
                      <div style={{ fontSize: '13px' }}>
                        <strong>#{idx + 1} {item.name}</strong> · @{roleObj?.name || item.roleId} ·{' '}
                        <span style={{ fontFamily: 'var(--font-mono)' }}>{item.price} {item.currency}</span>
                        {item.description ? <span style={{ color: 'var(--text-3)', marginLeft: '8px' }}>— {item.description}</span> : null}
                      </div>
                      <button
                        type="button"
                        className="btn btn--secondary"
                        onClick={() => {
                          const next = (config.shopItems ?? []).filter((_, i) => i !== idx);
                          updateConfig({ shopItems: next });
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
        </div>

        <div className="col-span-12">
          <Panel
            title={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <Award size={14} /> {t('LEVEL ROLE REWARDS')}
              </span>
            }
            accent
          >
            <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr auto', gap: 'var(--space-3)', marginBottom: 'var(--space-4)', alignItems: 'end' }}>
              <div className="form-group">
                <label className="form-label">{t("Target Level")}</label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  className="form-input"
                  value={newRewardLevel}
                  onChange={e => setNewRewardLevel(Number(e.target.value))}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t("Auto-Grant Role")}</label>
                <select
                  className="form-select"
                  value={newRewardRoleId}
                  onChange={e => setNewRewardRoleId(e.target.value)}
                >
                  <option value="">{t("-- Select Role --")}</option>
                  {(guildData?.roles ?? []).filter(r => r.id !== selectedGuild?.id && !r.managed).map(r => (
                    <option key={r.id} value={r.id}>@{r.name}</option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!newRewardRoleId || !Number.isInteger(Number(newRewardLevel)) || Number(newRewardLevel) < 1 || (config.levelRoleRewards?.length ?? 0) >= 25}
                onClick={() => {
                  const lvl = Math.max(1, Math.min(500, Math.round(Number(newRewardLevel) || 1)));
                  const existing = config.levelRoleRewards ?? [];
                  if (existing.some(r => r.level === lvl && r.roleId === newRewardRoleId)) return;
                  const next = [...existing, { level: lvl, roleId: newRewardRoleId }].sort((a, b) => a.level - b.level);
                  updateConfig({ levelRoleRewards: next });
                }}
              >
                <Plus size={14} /> {t("Add Milestone")}
              </button>
            </div>

            {(config.levelRoleRewards ?? []).length === 0 ? (
              <div style={{ fontSize: '12px', color: 'var(--text-3)' }}>{t("No level-based role rewards configured yet.")}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                {(config.levelRoleRewards ?? []).map((reward, idx) => {
                  const roleObj = (guildData?.roles ?? []).find(r => r.id === reward.roleId);
                  return (
                    <div
                      key={`${reward.level}-${reward.roleId}-${idx}`}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: 'var(--space-2) var(--space-3)',
                        backgroundColor: 'var(--surface-2)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ fontSize: '13px', fontFamily: 'var(--font-mono)' }}>
                        {t("LEVEL")} {reward.level} → @{roleObj?.name || reward.roleId}
                      </div>
                      <button
                        type="button"
                        className="btn btn--secondary"
                        onClick={() => {
                          const next = (config.levelRoleRewards ?? []).filter((_, i) => i !== idx);
                          updateConfig({ levelRoleRewards: next });
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
        </div>
      </div>

      {/* Economy Commands Panel (Full Width) */}
      <div className="grid-12" style={{ marginTop: 'var(--space-5)' }}>
        <div className="col-span-12">
          <Panel title={t("FINANCIAL & LEVELING COMMANDS ROUTING")} accent>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
              {[
                ...(config.economy?.commands ?? []),
                ...(config.levels?.commands ?? [])
              ].map(c => {
                const isLevelCmd = c.type === 'rank' || c.type === 'leaderboard';
                const moduleKey = isLevelCmd ? 'levels' : 'economy';
                const roles = guildData?.roles ?? [];
                return (
                  <CommandConfigRow
                    key={c.type}
                    cmd={c}
                    roles={roles}
                    onUpdate={updatedCmd => {
                      const currentList = config[moduleKey]?.commands ?? [];
                      const updatedList = currentList.map(x => x.type === c.type ? updatedCmd : x);
                      updateConfig({ [moduleKey]: { ...config[moduleKey], commands: updatedList } });
                    }}
                  />
                );
              })}
            </div>
          </Panel>
        </div>
      </div>
    </Workspace>
    </PermissionGuard>
  );
}

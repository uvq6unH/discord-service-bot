import React, { useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { 
  Activity, 
  Users, 
  Shield, 
  Wrench,
  Terminal, 
  FileText,
  Coins, 
  BarChart2, 
  Server, 
  Sword, 
  Trophy,
  Music, 
  Mic,
  Bell, 
  ChevronDown,
  Brain
} from 'lucide-react';

const Icons = {
  Activity,
  Users,
  Shield,
  Wrench,
  Terminal,
  FileText,
  Coins,
  BarChart2,
  Server,
  Sword,
  Trophy,
  Music,
  Mic,
  Bell,
  ChevronDown,
  Brain
};

import { NAVIGATION_SCHEMA } from './navigation.config.ts';
import { useLanguage } from '../context/LanguageContext.jsx';
import { useAuth } from '../../app/providers/AuthProvider.jsx';

export default function DomainRail({ selectedGuild }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const { t } = useLanguage();
  const { isBotAdmin } = useAuth() ?? {};

  // Find active domain by checking if location path matches any item's path
  const activeDomain = NAVIGATION_SCHEMA.find(domain =>
    domain.items.some(item => location.pathname.startsWith(item.to))
  ) ?? NAVIGATION_SCHEMA[0];

  // Helper to resolve icon component dynamically
  const renderIcon = (iconName, size = 16) => {
    const IconComponent = Icons[iconName];
    return IconComponent ? React.createElement(IconComponent, { size }) : React.createElement(Icons.Activity, { size });
  };

  const handleDomainChange = (domain) => {
    setDropdownOpen(false);
    // Navigate to the first accessible item of the selected domain
    const visibleItems = domain.items.filter(item => !item.botAdminOnly || isBotAdmin);
    if (visibleItems.length > 0) {
      navigate(visibleItems[0].to);
    }
  };

  return (
    <nav className="domain-rail" aria-label="Domain Operations">
      {/* Guild Context Header */}
      <div className="domain-rail__header">
        {selectedGuild?.icon ? (
          <img
            src={selectedGuild.icon}
            alt=""
            style={{ width: '32px', height: '32px', border: '1px solid var(--border)' }}
          />
        ) : (
          <div style={{
            width: '32px',
            height: '32px',
            backgroundColor: 'var(--surface-2)',
            border: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '12px',
            fontWeight: 'bold',
            fontFamily: 'var(--font-mono)'
          }}>
            {selectedGuild?.name ? selectedGuild.name.slice(0, 2).toUpperCase() : '??'}
          </div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <span style={{ fontSize: '13px', fontWeight: 'bold', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--text-1)' }}>
            {selectedGuild?.name}
          </span>
          <span style={{ fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {t("SECURE TERMINAL")}
          </span>
        </div>
      </div>

      {/* Domain Switcher Dropdown */}
      <div style={{ padding: 'var(--space-4) var(--space-4) var(--space-2) var(--space-4)', position: 'relative' }}>
        <button
          onClick={() => setDropdownOpen(!dropdownOpen)}
          style={{
            width: '100%',
            height: '38px',
            backgroundColor: 'var(--surface-1)',
            border: '1px solid var(--border-strong)',
            color: 'var(--text-1)',
            padding: '0 var(--space-3)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 'var(--space-2)',
            fontFamily: 'var(--font-mono)',
            fontSize: '12px',
            fontWeight: 'bold',
            cursor: 'pointer',
            textAlign: 'left'
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', minWidth: 0, flex: 1 }}>
            <span style={{
              width: '6px',
              height: '6px',
              backgroundColor: 'var(--accent)',
              flexShrink: 0
            }} />
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {t(activeDomain.label)}
            </span>
          </span>
          <Icons.ChevronDown size={14} style={{ color: 'var(--text-3)' }} />
        </button>

        {dropdownOpen && (
          <div style={{
            position: 'absolute',
            top: '100%',
            left: '16px',
            right: '16px',
            backgroundColor: 'var(--surface-1)',
            border: '1px solid var(--border-strong)',
            zIndex: 100,
            display: 'flex',
            flexDirection: 'column'
          }}>
            {NAVIGATION_SCHEMA.map(domain => (
              <button
                key={domain.id}
                onClick={() => handleDomainChange(domain)}
                style={{
                  width: '100%',
                  padding: 'var(--space-2-5) var(--space-3)',
                  backgroundColor: activeDomain.id === domain.id ? 'var(--surface-2)' : 'transparent',
                  border: 'none',
                  color: activeDomain.id === domain.id ? 'var(--text-1)' : 'var(--text-2)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  cursor: 'pointer',
                  textAlign: 'left',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--space-half)'
                }}
              >
                <span style={{ fontWeight: 'bold' }}>{t(domain.label)}</span>
                <span style={{ fontSize: '9px', color: 'var(--text-3)' }}>{t(domain.description)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Navigation Links for Active Domain */}
      <div className="domain-rail__content">
        <div>
          <div className="domain-rail__section-title">{t("ACTIVE WORKSPACE")}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
            {activeDomain.items
              .filter(item => !item.botAdminOnly || isBotAdmin)
              .map(item => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) => `btn`}
                style={({ isActive }) => ({
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-start',
                  gap: 'var(--space-2-5)',
                  height: '38px',
                  padding: '0 var(--space-3)',
                  backgroundColor: isActive ? 'var(--surface-2)' : 'transparent',
                  borderLeft: isActive ? '3px solid var(--accent)' : '3px solid transparent',
                  color: isActive ? 'var(--text-1)' : 'var(--text-2)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '12px',
                  textAlign: 'left',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  cursor: 'pointer'
                })}
              >
                {renderIcon(item.icon, 14)}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t(item.label)}</span>
              </NavLink>
            ))}
          </div>
        </div>
      </div>

      {/* Public legal links footer */}
      <div style={{
        padding: 'var(--space-4)',
        borderTop: '1px solid var(--border)',
        display: 'flex',
        justifyContent: 'space-around',
        gap: 'var(--space-2)',
        whiteSpace: 'nowrap',
        fontSize: '10px',
        fontFamily: 'var(--font-mono)',
        backgroundColor: 'var(--surface-0)'
      }}>
        <NavLink to="/terms" style={{ color: 'var(--text-3)', textDecoration: 'none' }} className="hover-accent">
          {t("TERMS OF SERVICE")}
        </NavLink>
        <span style={{ color: 'var(--border)' }}>|</span>
        <NavLink to="/privacy" style={{ color: 'var(--text-3)', textDecoration: 'none' }} className="hover-accent">
          {t("PRIVACY POLICY")}
        </NavLink>
      </div>
    </nav>
  );
}

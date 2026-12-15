import React, { useEffect, useRef, useState } from 'react';
import Workspace, { HeaderZone, StatusZone, KpiTile } from '../../../shared/layouts/Workspace.jsx';
import Panel from '../../../shared/primitives/Panel.jsx';
import IMEInput from '../../../shared/primitives/IMEInput.jsx';
import { useReminders } from '../hooks/useReminders.js';
import { useGuild } from '../../../shared/hooks/useGuild.js';
import { Trash2, Plus, Image as ImageIcon, X, Upload, HardDrive } from 'lucide-react';
import { useLanguage } from '../../../shared/context/LanguageContext.jsx';
import { REMINDER_IMAGE_PRESETS } from '../services/reminder.service.js';
import { api } from '../../../app/services/api/index.js';

const MAX_CLIENT_IMAGE_BYTES = 280 * 1024;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Không thể đọc file ảnh.'));
    reader.readAsDataURL(file);
  });
}

function estimateDataUriBytes(dataUri) {
  const idx = dataUri.indexOf('base64,');
  if (idx === -1) return dataUri.length;
  const b64 = dataUri.slice(idx + 7);
  return Math.floor((b64.length * 3) / 4);
}

async function compressImageFileForUpload(file) {
  if (!file) throw new Error('Chưa chọn file ảnh.');
  if (file.size > 10 * 1024 * 1024) {
    throw new Error('Ảnh quá lớn (tối đa 10 MB trước khi nén).');
  }

  if (file.type === 'image/gif') {
    if (file.size > MAX_CLIENT_IMAGE_BYTES) {
      throw new Error('Ảnh GIF động vượt quá 280 KB. Vui lòng chọn GIF nhỏ hơn hoặc ảnh PNG/JPG.');
    }
    return { name: file.name, dataBase64: await readFileAsDataUrl(file) };
  }

  if (file.size <= MAX_CLIENT_IMAGE_BYTES && ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    return { name: file.name, dataBase64: await readFileAsDataUrl(file) };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('File không phải ảnh hợp lệ.'));
      el.src = objectUrl;
    });

    const tryWidths = img.width > 1024 ? [1024, 720, 512] : [img.width, 640];
    for (const targetW of tryWidths) {
      const ratio = img.width > targetW ? targetW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * ratio));
      canvas.height = Math.max(1, Math.round(img.height * ratio));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Trình duyệt không hỗ trợ nén ảnh canvas.');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      for (const quality of [0.84, 0.72, 0.6, 0.45]) {
        const dataUri = canvas.toDataURL('image/jpeg', quality);
        if (estimateDataUriBytes(dataUri) <= MAX_CLIENT_IMAGE_BYTES) {
          return { name: file.name, dataBase64: dataUri };
        }
      }
    }
    throw new Error('Không thể nén ảnh xuống dưới 280 KB. Vui lòng chọn ảnh khác.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function resolveReminderPreviewUrl(imageUrl, guildId) {
  const trimmed = String(imageUrl ?? '').trim();
  if (trimmed.startsWith('redis-img:') && guildId) {
    const imgId = trimmed.slice('redis-img:'.length);
    return `/api/guilds/${encodeURIComponent(guildId)}/reminder-images/${encodeURIComponent(imgId)}`;
  }
  return trimmed;
}

function ReminderItemRow({ reminder, channels, members, roles, guildId, uploadedImages, onImagesChange, onUpdate, onRemove }) {
  const fileInputRef = useRef(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [previewFailed, setPreviewFailed] = useState(false);

  const previewUrl = resolveReminderPreviewUrl(reminder.imageUrl, guildId);
  useEffect(() => {
    setPreviewFailed(false);
  }, [previewUrl]);
  const { t } = useLanguage();
  const textChannels = channels.filter(c => c.type === 0 || c.type === 5);

  const uIds = Array.isArray(reminder.userIds) ? reminder.userIds : [];
  const rIds = Array.isArray(reminder.roleIds) ? reminder.roleIds : [];

  const selectedUsers = uIds.map(id => members.find(m => m.id === id) || { id, username: `User ${id}`, displayName: `User ${id}` });
  const availableUsers = members.filter(m => !uIds.includes(m.id));

  const selectedRoles = rIds.map(id => roles.find(r => r.id === id) || { id, name: `Role ${id}` });
  const availableRoles = roles.filter(r => !rIds.includes(r.id) && r.name !== '@everyone');

  const handleAddUser = (userId) => {
    onUpdate(reminder.id, { userIds: [...uIds, userId] });
  };

  const handleRemoveUser = (userId) => {
    onUpdate(reminder.id, { userIds: uIds.filter(id => id !== userId) });
  };

  const handleAddRole = (roleId) => {
    onUpdate(reminder.id, { roleIds: [...rIds, roleId] });
  };

  const handleRemoveRole = (roleId) => {
    onUpdate(reminder.id, { roleIds: rIds.filter(id => id !== roleId) });
  };

  const isMessageEmpty = !String(reminder.message ?? '').trim();
  const isChannelEmpty = !reminder.channelId;

  return (
    <div style={{
      background: 'var(--surface-1)',
      border: '1px solid var(--border)',
      padding: 'var(--space-4)',
      display: 'flex',
      flexDirection: 'column',
      gap: 'var(--space-3)'
    }}>
      <div style={{ display: 'flex', gap: 'var(--space-3)', alignItems: 'flex-start' }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          
          {/* Message Input */}
          <div className="form-group">
            <label className="form-label" style={{ fontSize: '10px', display: 'flex', justifyContent: 'space-between' }}>
              <span>{t("Alert Message Payload")} *</span>
              {isMessageEmpty && (
                <span style={{ color: 'var(--red)', fontWeight: 'bold' }}>{t("(Required)")}</span>
              )}
            </label>
            <IMEInput
              className="form-input"
              style={{
                fontSize: '12px',
                borderColor: isMessageEmpty ? 'var(--red)' : undefined,
                boxShadow: isMessageEmpty ? '0 0 0 1px var(--red)' : undefined
              }}
              value={reminder.message}
              placeholder={t("System notification content...")}
              onChange={e => onUpdate(reminder.id, { message: e.target.value })}
            />
          </div>

          {/* Targets */}
          <div className="reminder-target-grid" style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--space-3)' }}>
            {/* Users */}
            <div className="form-group">
              <label className="form-label" style={{ fontSize: '10px' }}>{t("Mention Users")}</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)', marginBottom: 'var(--space-2)' }}>
                {selectedUsers.map(u => (
                  <span key={u.id} style={{
                    backgroundColor: 'var(--surface-2)',
                    border: '1px solid var(--border)',
                    padding: 'var(--space-1) var(--space-2)',
                    fontSize: '11px',
                    color: 'var(--text-1)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 'var(--space-1-5)'
                  }}>
                    {u.displayName || u.username}
                    <span
                      onClick={() => handleRemoveUser(u.id)}
                      style={{ color: 'var(--red)', cursor: 'pointer', fontWeight: 'bold' }}
                      title="Remove user"
                    >
                      ×
                    </span>
                  </span>
                ))}
                {selectedUsers.length === 0 && (
                  <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>{t("No users selected")}</span>
                )}
              </div>
              <select
                className="form-select"
                style={{ fontSize: '11px', padding: 'var(--space-1) var(--space-2)', height: 'auto', display: 'inline-block', width: 'auto' }}
                value=""
                onChange={e => {
                  if (e.target.value) {
                    handleAddUser(e.target.value);
                    e.target.value = '';
                  }
                }}
              >
                <option value="">{t("+ Add User...")}</option>
                {availableUsers.map(u => (
                  <option key={u.id} value={u.id}>{u.displayName || u.username}</option>
                ))}
              </select>
            </div>

            {/* Roles */}
            <div className="form-group">
              <label className="form-label" style={{ fontSize: '10px' }}>{t("Mention Roles")}</label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)', marginBottom: 'var(--space-2)' }}>
                {selectedRoles.map(r => (
                  <span key={r.id} style={{
                    backgroundColor: 'var(--surface-2)',
                    border: '1px solid var(--border)',
                    padding: 'var(--space-1) var(--space-2)',
                    fontSize: '11px',
                    color: 'var(--text-1)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 'var(--space-1-5)'
                  }}>
                    {r.name}
                    <span
                      onClick={() => handleRemoveRole(r.id)}
                      style={{ color: 'var(--red)', cursor: 'pointer', fontWeight: 'bold' }}
                      title="Remove role"
                    >
                      ×
                    </span>
                  </span>
                ))}
                {selectedRoles.length === 0 && (
                  <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>{t("No roles selected")}</span>
                )}
              </div>
              <select
                className="form-select"
                style={{ fontSize: '11px', padding: 'var(--space-1) var(--space-2)', height: 'auto', display: 'inline-block', width: 'auto' }}
                value=""
                onChange={e => {
                  if (e.target.value) {
                    handleAddRole(e.target.value);
                    e.target.value = '';
                  }
                }}
              >
                <option value="">{t("+ Add Role...")}</option>
                {availableRoles.map(r => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="reminder-meta-grid" style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--space-3)' }}>
            {/* Target Timestamp */}
            <div className="form-group">
              <label className="form-label" style={{ fontSize: '10px' }}>{t("Target Timestamp")}</label>
              <input
                type="datetime-local"
                className="form-input"
                style={{ fontSize: '12px', fontFamily: 'var(--font-mono)' }}
                value={(() => {
                  if (!reminder.time) return '';
                  const date = new Date(reminder.time);
                  if (isNaN(date.getTime())) return '';
                  const pad = n => String(n).padStart(2, '0');
                  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
                })()}
                onChange={e => {
                  if (e.target.value) {
                    onUpdate(reminder.id, { time: new Date(e.target.value).toISOString() });
                  }
                }}
              />
            </div>

            {/* Repeat Frequency */}
            <div className="form-group">
              <label className="form-label" style={{ fontSize: '10px' }}>{t("Recurrence Interval")}</label>
              <select
                className="form-select"
                style={{ fontSize: '12px', fontFamily: 'var(--font-mono)' }}
                value={reminder.repeat ?? 'none'}
                onChange={e => onUpdate(reminder.id, { repeat: e.target.value })}
              >
                <option value="none">{t("RUN_ONCE") || "RUN_ONCE"}</option>
                <option value="hourly">{t("HOURLY_CRON") || "HOURLY_CRON"}</option>
                <option value="daily">{t("DAILY_CRON") || "DAILY_CRON"}</option>
                <option value="weekly">{t("WEEKLY_CRON") || "WEEKLY_CRON"}</option>
                <option value="monthly">{t("MONTHLY_CRON") || "MONTHLY_CRON"}</option>
              </select>
            </div>
          </div>

          {/* Attached Image / Preset Image ("Ảnh chọn trước") */}
          <div className="form-group" style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--space-3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-2)' }}>
              <label className="form-label" style={{ fontSize: '10px', display: 'flex', alignItems: 'center', gap: 'var(--space-1)', margin: 0 }}>
                <ImageIcon size={12} style={{ color: 'var(--primary, #5865F2)' }} />
                <span>{t("Attached Banner / Preset Image (Optional)")}</span>
              </label>
              {String(reminder.imageUrl ?? '').trim() && (
                <button
                  type="button"
                  onClick={() => onUpdate(reminder.id, { imageUrl: '' })}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--red)',
                    fontSize: '10px',
                    fontFamily: 'var(--font-mono)',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: 0
                  }}
                  title={t("Remove Image")}
                >
                  <X size={12} /> {t("Remove Image")}
                </button>
              )}
            </div>

            {/* Upload from computer + Quick Presets */}
            <div style={{ marginBottom: 'var(--space-2)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file || !guildId) return;
                  setUploadError('');
                  setUploadingImage(true);
                  try {
                    const payload = await compressImageFileForUpload(file);
                    const res = await api.uploadReminderImage(guildId, payload);
                    if (res?.image?.ref) {
                      onImagesChange((prev) => [res.image, ...prev.filter((i) => i.id !== res.image.id)]);
                      onUpdate(reminder.id, { imageUrl: res.image.ref });
                    }
                  } catch (err) {
                    setUploadError(err?.message || 'Tải ảnh lên thất bại.');
                  } finally {
                    setUploadingImage(false);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn--secondary"
                disabled={uploadingImage || !guildId}
                onClick={() => fileInputRef.current?.click()}
                style={{
                  fontSize: '11px',
                  padding: 'var(--space-1) var(--space-2-5)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <Upload size={12} />
                {uploadingImage ? t("Compressing & Uploading...") : t("Choose Image from Device")}
              </button>
              <span style={{ fontSize: '10px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                PNG / JPG / WebP / GIF (≤ 300 KB Upstash)
              </span>
            </div>

            {uploadError && (
              <div style={{ fontSize: '11px', color: 'var(--red)', fontFamily: 'var(--font-mono)', marginBottom: 'var(--space-2)' }}>
                ⚠️ {uploadError}
              </div>
            )}

            {/* Guild Upstash Uploaded Images Library */}
            {uploadedImages?.length > 0 && (
              <div style={{ marginBottom: 'var(--space-2-5)' }}>
                <span style={{ fontSize: '10px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', display: 'flex', alignItems: 'center', gap: '4px', marginBottom: 'var(--space-1-5)' }}>
                  <HardDrive size={11} /> {t("Server Saved Images (Upstash)")} ({uploadedImages.length}/20):
                </span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)' }}>
                  {uploadedImages.map((img) => {
                    const isSelected = String(reminder.imageUrl ?? '').trim() === img.ref;
                    return (
                      <div
                        key={img.id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          background: isSelected ? 'rgba(88, 101, 242, 0.15)' : 'var(--surface-2)',
                          border: isSelected ? '1px solid var(--primary, #5865F2)' : '1px solid var(--border)',
                          borderRadius: '4px',
                          padding: '3px 6px',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => onUpdate(reminder.id, { imageUrl: isSelected ? '' : img.ref })}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            cursor: 'pointer',
                            color: isSelected ? 'var(--primary, #5865F2)' : 'var(--text-2)',
                            fontSize: '11px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px'
                          }}
                          title={`${img.name} (${Math.round((img.size || 0) / 1024)} KB)`}
                        >
                          <img
                            src={`/api/guilds/${encodeURIComponent(guildId)}/reminder-images/${encodeURIComponent(img.id)}`}
                            alt={img.name}
                            style={{ width: '20px', height: '14px', objectFit: 'cover', borderRadius: '2px' }}
                          />
                          <span style={{ maxWidth: '120px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {img.name}
                          </span>
                          {isSelected && <span style={{ fontSize: '10px', fontWeight: 'bold' }}>✓</span>}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await api.deleteReminderImage(guildId, img.id);
                              onImagesChange((prev) => prev.filter((item) => item.id !== img.id));
                              if (isSelected) {
                                onUpdate(reminder.id, { imageUrl: '' });
                              }
                            } catch (err) {
                              setUploadError(err?.message || 'Không thể xóa ảnh.');
                            }
                          }}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: '0 2px',
                            cursor: 'pointer',
                            color: 'var(--text-3)',
                            display: 'inline-flex',
                            alignItems: 'center'
                          }}
                          title={t("Delete from Upstash")}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Quick Presets Selection ("Ảnh chọn trước") */}
            <div style={{ marginBottom: 'var(--space-2)' }}>
              <span style={{ fontSize: '10px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', display: 'block', marginBottom: 'var(--space-1-5)' }}>
                {t("Quick Presets")}:
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1-5)' }}>
                {REMINDER_IMAGE_PRESETS.map((preset) => {
                  const isSelected = String(reminder.imageUrl ?? '').trim() === preset.url;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => onUpdate(reminder.id, { imageUrl: isSelected ? '' : preset.url })}
                      style={{
                        background: isSelected ? 'rgba(88, 101, 242, 0.15)' : 'var(--surface-2)',
                        border: isSelected ? '1px solid var(--primary, #5865F2)' : '1px solid var(--border)',
                        color: isSelected ? 'var(--primary, #5865F2)' : 'var(--text-2)',
                        padding: 'var(--space-1) var(--space-2-5)',
                        fontSize: '11px',
                        cursor: 'pointer',
                        borderRadius: '4px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        transition: 'all 0.15s ease'
                      }}
                      title={preset.desc}
                    >
                      <span>{preset.name}</span>
                      {isSelected && <span style={{ fontSize: '10px', fontWeight: 'bold' }}>✓</span>}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom Image URL Input */}
            <div>
              <IMEInput
                className="form-input"
                style={{ fontSize: '12px', width: '100%', fontFamily: 'var(--font-mono)' }}
                value={reminder.imageUrl ?? ''}
                placeholder={t("Paste image link (https://...) or select a preset above...")}
                onChange={e => onUpdate(reminder.id, { imageUrl: e.target.value })}
              />
            </div>

            {/* Live Image Preview Card */}
            {String(reminder.imageUrl ?? '').trim() && (() => {
              const rawImg = String(reminder.imageUrl ?? '').trim();
              const previewSrc = resolveReminderPreviewUrl(rawImg, guildId);
              const isRedisStored = rawImg.startsWith('redis-img:');
              return (
              <div style={{
                marginTop: 'var(--space-2-5)',
                padding: 'var(--space-2)',
                background: 'var(--surface-2)',
                border: '1px solid var(--border)',
                borderRadius: '6px',
                display: 'flex',
                gap: 'var(--space-3)',
                alignItems: 'center'
              }}>
                <div style={{
                  width: '96px',
                  height: '54px',
                  borderRadius: '4px',
                  overflow: 'hidden',
                  background: 'rgba(0,0,0,0.2)',
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}>
                  {previewFailed ? (
                    <span style={{ fontSize: '10px', color: 'var(--red)', fontFamily: 'var(--font-mono)' }}>Failed</span>
                  ) : (
                    <img
                      key={previewSrc}
                      src={previewSrc}
                      alt="Reminder Banner Preview"
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      onError={() => setPreviewFailed(true)}
                    />
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                  <div style={{ fontSize: '11px', color: 'var(--text-1)', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>{t("Image Preview")}</span>
                    <span style={{ fontSize: '9px', background: 'rgba(88, 101, 242, 0.2)', color: 'var(--primary, #5865F2)', padding: '1px 5px', borderRadius: '3px', fontFamily: 'var(--font-mono)' }}>
                      {isRedisStored ? 'UPSTASH' : 'ATTACHED'}
                    </span>
                  </div>
                  <div style={{ fontSize: '10px', color: 'var(--text-3)', fontFamily: 'var(--font-mono)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                    {rawImg}
                  </div>
                </div>
              </div>
              );
            })()}
          </div>

          {/* Target Channel */}
          <div className="form-group" style={{ borderTop: '1px solid var(--border)', paddingTop: 'var(--space-3)' }}>
            <label className="form-label" style={{ fontSize: '10px', display: 'flex', justifyContent: 'space-between' }}>
              <span>{t("Target Channel Broadcast")} *</span>
              {isChannelEmpty && (
                <span style={{ color: 'var(--red)', fontWeight: 'bold' }}>{t("(Required)")}</span>
              )}
            </label>
            <select
              className="form-select"
              style={{
                fontSize: '12px',
                fontFamily: 'var(--font-mono)',
                borderColor: isChannelEmpty ? 'var(--red)' : undefined,
                boxShadow: isChannelEmpty ? '0 0 0 1px var(--red)' : undefined
              }}
              value={reminder.channelId ?? ''}
              onChange={e => onUpdate(reminder.id, { channelId: e.target.value })}
            >
              <option value="">{t("-- Select Channel (Required) --")}</option>
              {textChannels.map(c => <option key={c.id} value={c.id}>#{c.name}</option>)}
            </select>
          </div>

        </div>

        {/* Trash button */}
        <button
          className="btn btn--danger"
          style={{ marginTop: 'var(--space-5)', padding: 'var(--space-2-5)' }}
          onClick={() => onRemove(reminder.id)}
          title={t("Delete Reminder Job")}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}

export default function ReminderServicesPage() {
  const { selectedGuild } = useGuild();
  const {
    config,
    loading,
    channels,
    roles,
    members,
    updateConfig,
    addReminder,
    removeReminder,
    updateReminder
  } = useReminders();
  const { t } = useLanguage();
  const [uploadedImages, setUploadedImages] = useState([]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedGuild?.id) {
      setUploadedImages([]);
      return;
    }
    api.listReminderImages(selectedGuild.id)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.images)) {
          setUploadedImages(res.images);
        }
      })
      .catch(() => {
        if (!cancelled) setUploadedImages([]);
      });
    return () => { cancelled = true; };
  }, [selectedGuild?.id]);

  if (loading || !config) {
    return (
      <div style={{ padding: 'var(--space-10)', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
        {t("LAUNCHING CRON CONTROLLERS...")}
      </div>
    );
  }

  const isEnabled = config.remindersEnabled ?? false;
  const reminders = config.reminders ?? [];
  const hasIncompleteReminders = reminders.some(r => !r.channelId || !String(r.message ?? '').trim());

  // Count unique channels used
  const activeChannelsCount = new Set(
    reminders.map(r => r.channelId).filter(Boolean)
  ).size;

  const serverName = selectedGuild?.name ? selectedGuild.name.toUpperCase() : '';

  return (
    <Workspace>
      {/* 1. Header Zone */}
      <HeaderZone
        title={serverName ? `${serverName} // SCHEDULED REMINDER SERVICES` : 'SCHEDULED REMINDER SERVICES'}
        subtitle={t("Manage scheduled alert notifications, recurring cron tasks, and target channels broadcasts.")}
      />

      {/* 2. Status Zone */}
      <StatusZone>
        <KpiTile 
          label={t("Reminder System Status")} 
          value={isEnabled ? t('NOMINAL') : t('OFFLINE')} 
          sub="REMINDER_CRON_STATE"
        />
        <KpiTile 
          label={t("Active Jobs Count")} 
          value={reminders.length} 
          sub="SCHEDULED_EVENTS"
        />
        <KpiTile 
          label={t("Target Broadcast Rooms")} 
          value={activeChannelsCount} 
          sub="UNIQUE_CHANNELS"
        />
      </StatusZone>

      {/* 3. Workspace Zone */}
      <div className="grid-12">
        <div className="col-span-12">
          <Panel title={t("CRON SCHEDULER SYSTEM")} accent>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border)', paddingBottom: 'var(--space-4)' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-half)' }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', fontWeight: 'bold', color: 'var(--text-1)' }}>
                  {t("SCHEDULER ENGINE POWER")}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-3)' }}>
                  {t("Enables alert threads and job execution.")}
                </span>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  className="toggle-switch__input"
                  checked={isEnabled}
                  onChange={e => updateConfig({ remindersEnabled: e.target.checked })}
                />
                <div className="toggle-switch__track">
                  <div className="toggle-switch__thumb" />
                </div>
              </label>
            </div>

            {/* Incomplete warning banner */}
            {isEnabled && hasIncompleteReminders && reminders.length > 0 && (
              <div style={{
                marginTop: 'var(--space-4)',
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid var(--red)',
                padding: 'var(--space-2-5) var(--space-4)',
                color: 'var(--red)',
                fontSize: '11px',
                fontFamily: 'var(--font-mono)',
                display: 'flex',
                alignItems: 'center',
                gap: 'var(--space-2)'
              }}>
                <span>⚠️</span>
                <span>{t("Attention: Target broadcast channel and alert message payload are required before committing.")}</span>
              </div>
            )}

            {/* List reminders */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)', marginTop: 'var(--space-4)', opacity: isEnabled ? 1 : 0.4, pointerEvents: isEnabled ? 'auto' : 'none' }}>
              {reminders.map(r => (
                <ReminderItemRow
                  key={r.id}
                  reminder={r}
                  channels={channels}
                  roles={roles}
                  members={members}
                  guildId={selectedGuild?.id}
                  uploadedImages={uploadedImages}
                  onImagesChange={setUploadedImages}
                  onUpdate={updateReminder}
                  onRemove={removeReminder}
                />
              ))}

              {reminders.length === 0 && (
                <p style={{ color: 'var(--text-3)', fontSize: '13px', fontFamily: 'var(--font-mono)', padding: 'var(--space-4) 0' }}>
                  {t("[ NO REGISTERED RUNTIME CRON JOBS ]")}
                </p>
              )}

              <button
                className="btn btn--secondary"
                style={{ alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}
                onClick={addReminder}
              >
                <Plus size={14} /> {t("ADD NEW RUNTIME JOB")}
              </button>
            </div>
          </Panel>
        </div>
      </div>
    </Workspace>
  );
}

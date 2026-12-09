const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clean = (value, max) => String(value ?? '').replace(/[<>\u0000-\u001f]/g, ' ').trim().slice(0, max);
const html = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));

async function sendNewsEmails(supabase, notification) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.WARWORLD_EMAIL_FROM || '').trim();
  if (!apiKey || !from) return { status: 'not_configured', sent: 0, skipped: 0, failed: 0 };

  const { data: preferences, error: prefError } = await supabase
    .from('ww_notification_preferences').select('user_id').eq('email_news', true).limit(1000);
  if (prefError) throw prefError;
  const ids = (preferences || []).map(row => row.user_id).filter(Boolean);
  if (!ids.length) return { status: 'no_opted_in_players', sent: 0, skipped: 0, failed: 0 };

  const { data: existing, error: logError } = await supabase
    .from('ww_notification_email_log').select('user_id,status').eq('notification_id', notification.id);
  if (logError) throw logError;
  const sentAlready = new Set((existing || []).filter(row => row.status === 'sent').map(row => row.user_id));
  let sent = 0, skipped = sentAlready.size, failed = 0;
  const queue = ids.filter(id => !sentAlready.has(id));

  // Small concurrency limit protects the free email tier and avoids bursts.
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const userId = queue[cursor++];
      try {
        const { data: userResult, error: userError } = await supabase.auth.admin.getUserById(userId);
        if (userError) throw userError;
        const email = String(userResult?.user?.email || '').trim();
        if (!email || !userResult?.user?.email_confirmed_at) {
          await supabase.from('ww_notification_email_log').upsert({
            notification_id: notification.id, user_id: userId, status: 'skipped', error_code: 'email_unverified_or_missing'
          }, { onConflict: 'notification_id,user_id' });
          skipped++;
          continue;
        }
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from,
            to: [email],
            subject: 'WARWORLD — ' + notification.title,
            html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;background:#101722;color:#edf4ff;padding:28px;border-radius:14px"><div style="letter-spacing:4px;color:#7dd3fc;font-weight:bold">WARWORLD</div><h1 style="font-size:24px">' + html(notification.title) + '</h1><p style="white-space:pre-wrap;line-height:1.6">' + html(notification.body) + '</p><hr style="border-color:#334155"><p style="color:#94a3b8;font-size:12px">Tu reçois cet e-mail car tu as activé les annonces de nouveautés WARWORLD. Tu peux désactiver ces e-mails dans les paramètres du jeu.</p></div>'
          })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error('resend_' + response.status);
        const { error: saveError } = await supabase.from('ww_notification_email_log').upsert({
          notification_id: notification.id, user_id: userId, status: 'sent',
          provider_id: clean(payload?.id, 120) || null, error_code: null
        }, { onConflict: 'notification_id,user_id' });
        if (saveError) throw saveError;
        sent++;
      } catch (error) {
        failed++;
        await supabase.from('ww_notification_email_log').upsert({
          notification_id: notification.id, user_id: userId, status: 'failed',
          error_code: clean(error?.message || 'send_failed', 100)
        }, { onConflict: 'notification_id,user_id' }).catch(() => {});
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  await supabase.from('ww_notifications').update({
    email_sent_count: sent, email_sent_at: sent ? new Date().toISOString() : null
  }).eq('id', notification.id);
  return { status: failed ? 'partial' : 'complete', sent, skipped, failed };
}

export function registerNotificationRoutes(app, supabase, authenticatedUser, requireDeveloper, rateLimit) {
  app.post('/api/player/notification-email-test', rateLimit({ windowMs: 60 * 60 * 1000, max: 3 }), async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res);
      if (!user) return;
      if (!user.email_confirmed_at || !user.email) {
        return res.status(403).json({ error: 'Confirme ton adresse e-mail avant de demander un test.' });
      }
      const { data: preference, error: preferenceError } = await supabase
        .from('ww_notification_preferences').select('email_news').eq('user_id', user.id).maybeSingle();
      if (preferenceError) throw preferenceError;
      if (!preference?.email_news) {
        return res.status(409).json({ error: 'Active d’abord les e-mails de nouveautés dans les paramètres.' });
      }
      const apiKey = String(process.env.RESEND_API_KEY || '').trim();
      const from = String(process.env.WARWORLD_EMAIL_FROM || '').trim();
      if (!apiKey || !from) {
        return res.status(503).json({ error: 'L’envoi d’e-mails n’est pas encore configuré.' });
      }
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from,
          to: [String(user.email).trim()],
          subject: 'WARWORLD — Test des notifications',
          html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;background:#101722;color:#edf4ff;padding:28px;border-radius:14px"><div style="letter-spacing:4px;color:#7dd3fc;font-weight:bold">WARWORLD</div><h1>Tout fonctionne !</h1><p>Ce message confirme que les e-mails de nouveautés WARWORLD sont activés pour ton compte.</p><p style="color:#94a3b8;font-size:12px">Tu peux désactiver ces e-mails dans les paramètres du jeu.</p></div>'
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('WARWORLD test email provider error:', response.status, clean(payload?.message || payload?.name || 'provider_error', 100));
        return res.status(502).json({ error: 'Le fournisseur d’e-mails a refusé le message de test.' });
      }
      res.json({ ok: true, message: 'E-mail de test envoyé. Vérifie ta boîte de réception et les spams.' });
    } catch (error) {
      console.error('WARWORLD test email:', error?.message);
      res.status(500).json({ error: 'Impossible d’envoyer le message de test.' });
    }
  });

  app.get('/api/player/notifications', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res); if (!user) return;
      const { data: rows, error } = await supabase.from('ww_notifications')
        .select('id,title,body,kind,created_at,published_at')
        .eq('published', true).order('published_at', { ascending: false }).limit(30);
      if (error) throw error;
      const ids = (rows || []).map(row => row.id);
      let readIds = new Set();
      if (ids.length) {
        const { data: reads, error: readError } = await supabase.from('ww_notification_reads')
          .select('notification_id').eq('user_id', user.id).in('notification_id', ids);
        if (readError) throw readError;
        readIds = new Set((reads || []).map(row => row.notification_id));
      }
      res.json({ items: (rows || []).map(row => ({ ...row, read: readIds.has(row.id) })), unread: ids.filter(id => !readIds.has(id)).length });
    } catch (error) {
      console.error('WARWORLD notifications:', error?.message);
      res.status(500).json({ error: 'Impossible de charger les notifications.' });
    }
  });

  app.post('/api/player/notifications/:id/read', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res); if (!user) return;
      const id = String(req.params.id || '');
      if (!UUID.test(id)) return res.status(400).json({ error: 'Notification invalide.' });
      const { error } = await supabase.from('ww_notification_reads').upsert({
        notification_id: id, user_id: user.id, read_at: new Date().toISOString()
      }, { onConflict: 'notification_id,user_id' });
      if (error) throw error;
      res.json({ ok: true });
    } catch (error) {
      console.error('WARWORLD notification read:', error?.message);
      res.status(500).json({ error: 'Impossible de marquer la notification comme lue.' });
    }
  });

  app.get('/api/player/notification-preferences', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res); if (!user) return;
      const { data, error } = await supabase.from('ww_notification_preferences')
        .select('email_news,updated_at').eq('user_id', user.id).maybeSingle();
      if (error) throw error;
      res.json({ emailNews: !!data?.email_news, updatedAt: data?.updated_at || null });
    } catch (error) {
      console.error('WARWORLD notification preferences:', error?.message);
      res.status(500).json({ error: 'Impossible de lire les préférences.' });
    }
  });

  app.put('/api/player/notification-preferences', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res); if (!user) return;
      if (!user.email_confirmed_at) return res.status(403).json({ error: 'Confirme ton adresse e-mail avant de t’abonner.' });
      if (typeof req.body?.emailNews !== 'boolean') return res.status(400).json({ error: 'Préférence invalide.' });
      const { error } = await supabase.from('ww_notification_preferences').upsert({
        user_id: user.id, email_news: req.body.emailNews, updated_at: new Date().toISOString()
      }, { onConflict: 'user_id' });
      if (error) throw error;
      res.json({ ok: true, emailNews: req.body.emailNews });
    } catch (error) {
      console.error('WARWORLD update preferences:', error?.message);
      res.status(500).json({ error: 'Impossible d’enregistrer les préférences.' });
    }
  });

  app.post('/api/player/notifications/test-email', rateLimit({ windowMs: 60000, max: 3 }), async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const user = await authenticatedUser(req, res);
      if (!user) return;
      if (!user.email_confirmed_at) {
        return res.status(403).json({ error: 'Confirme ton adresse e-mail avant de demander un test.' });
      }

      const apiKey = String(process.env.RESEND_API_KEY || '').trim();
      const from = String(process.env.WARWORLD_EMAIL_FROM || '').trim();
      if (!apiKey || !from) {
        return res.status(503).json({ error: 'L’envoi d’e-mails n’est pas configuré sur le serveur.' });
      }

      const { data: account, error: accountError } = await supabase.auth.admin.getUserById(user.id);
      if (accountError) throw accountError;
      const email = String(account?.user?.email || '').trim();
      if (!email || email.toLowerCase() !== String(user.email || '').trim().toLowerCase()) {
        return res.status(404).json({ error: 'Adresse e-mail du compte introuvable.' });
      }

      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from,
          to: [email],
          subject: 'WARWORLD — e-mail de test',
          html: '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;background:#101722;color:#edf4ff;padding:26px;border-radius:14px"><div style="letter-spacing:4px;color:#7dd3fc;font-weight:bold">WARWORLD</div><h1 style="font-size:22px">Ton e-mail de test fonctionne.</h1><p>Cette adresse est bien reliée à ton compte WARWORLD. Tu peux fermer ce message.</p></div>'
        })
      });
      if (!response.ok) {
        console.error('WARWORLD test email provider error:', response.status);
        return res.status(502).json({ error: 'Le fournisseur d’e-mails a refusé le message de test.' });
      }
      res.json({ ok: true, message: 'E-mail de test envoyé. Vérifie ta boîte de réception.' });
    } catch (error) {
      console.error('WARWORLD test email:', error?.message);
      res.status(500).json({ error: 'Impossible d’envoyer le message de test.' });
    }
  });

  app.get('/api/admin/notifications', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const admin = await requireDeveloper(req, res); if (!admin) return;
      const { data, error } = await supabase.from('ww_notifications')
        .select('id,title,body,kind,published,created_at,published_at,email_sent_count,email_sent_at')
        .order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      res.json({ items: data || [] });
    } catch (error) {
      console.error('WARWORLD admin notifications:', error?.message);
      res.status(500).json({ error: 'Impossible de charger les annonces.' });
    }
  });

  app.post('/api/admin/notifications', rateLimit({ windowMs: 60000, max: 5 }), async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const admin = await requireDeveloper(req, res); if (!admin) return;
      const title = clean(req.body?.title, 120);
      const body = clean(req.body?.body, 2000);
      const kind = ['news','update','event','maintenance','alert'].includes(req.body?.kind) ? req.body.kind : 'news';
      const publish = req.body?.publish !== false;
      if (title.length < 3 || !body) return res.status(400).json({ error: 'Titre et contenu requis.' });
      const { data: notification, error } = await supabase.from('ww_notifications').insert({
        title, body, kind, published: publish, created_by: admin.id,
        published_at: publish ? new Date().toISOString() : null
      }).select('*').single();
      if (error) throw error;
      let email = { status: 'not_requested', sent: 0, skipped: 0, failed: 0 };
      if (publish && req.body?.sendEmail === true) {
        try {
          email = await sendNewsEmails(supabase, notification);
        } catch (error) {
          console.error('WARWORLD email broadcast:', error?.message);
          email = { status: 'error', sent: 0, skipped: 0, failed: 0 };
        }
      }
      res.status(201).json({ ok: true, notification, email });
    } catch (error) {
      console.error('WARWORLD create notification:', error?.message);
      res.status(500).json({ error: 'Impossible de publier cette annonce.' });
    }
  });
}

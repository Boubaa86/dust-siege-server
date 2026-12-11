
import express from 'express';
import { createServer } from 'node:http';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { supabase, authSupabase } from './supabase.js';
import { WW_MOD_PAYPAL_CATALOG } from './ww-mod-paypal-catalog.js';
import { registerSocialRoutes } from './social-routes.js';
import { registerNotificationRoutes } from './notifications.js';
import agoraToken from 'agora-token';
import { initRenderPostgres, renderPostgresReady, recordMatch, getMatchHistory, getMatchMetrics, getLeaderboard } from './render-db.js';
const { RtcTokenBuilder, RtcRole } = agoraToken;

const app=express(),server=createServer(app),wss=new WebSocketServer({server,path:'/',maxPayload:16*1024,perMessageDeflate:false});
app.disable('x-powered-by');
app.use(express.json({limit:'200kb'}));
app.set('trust proxy',1);
const rateBuckets=new Map();
function rateLimit({windowMs=60000,max=40}={}) {
  return (req,res,next)=>{
    const now=Date.now(),key=(req.ip||req.socket.remoteAddress||'unknown')+':'+req.path;
    let bucket=rateBuckets.get(key);
    if(!bucket||now-bucket.start>=windowMs){bucket={start:now,count:0};rateBuckets.set(key,bucket)}
    bucket.count++;
    res.setHeader('RateLimit-Limit',String(max));
    res.setHeader('RateLimit-Remaining',String(Math.max(0,max-bucket.count)));
    if(bucket.count>max)return res.status(429).json({error:'Trop de requêtes. Réessaie dans un instant.'});
    if(rateBuckets.size>4000){for(const [k,v] of rateBuckets)if(now-v.start>=windowMs)rateBuckets.delete(k)}
    next();
  };
}
app.use(['/score','/reg','/ref','/claim'],rateLimit({windowMs:60000,max:20}));
app.use('/api/social',rateLimit({windowMs:60000,max:60}));

app.use((req,res,next)=>{res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');res.setHeader('Access-Control-Allow-Methods','GET, PUT, POST, DELETE, OPTIONS');if(req.method==='OPTIONS')return res.sendStatus(204);next()});
app.use(express.static('.'));
const TABLE='dust_siege_players';
const safeId=v=>String(v||'').trim().slice(0,80);
const safeName=v=>String(v||'Joueur').replace(/[<>\u0000-\u001f]/g,'').trim().slice(0,24)||'Joueur';
const NAME_PARTS_A=['Shadow','Ghost','Iron','Dark','Storm','Silent','Frost','Rogue','Steel','Night','Rapid','Crimson','Phantom','Wild','Blaze','Toxic'];
const NAME_PARTS_B=['Wolf','Viper','Falcon','Sniper','Raven','Tiger','Hawk','Panther','Reaper','Eagle','Fox','Hunter','Dragon','Specter','Warden','Cobra'];
async function ensurePlayerProfile(user){
  const playerId=safeId(user?.id);
  if(!playerId)throw new Error('Identifiant de compte manquant');
  const preferredName=safeName(user?.user_metadata?.display_name||user?.user_metadata?.nickname||'');
  const player=await getPlayer(playerId);
  // Le pseudo du compte Supabase est la source de vérité partagée avec le Hub.
  if(preferredName && preferredName!=='Joueur'){
    if(player?.name!==preferredName)return await putPlayer(playerId,{name:preferredName});
    return player;
  }
  if(player?.name&&player.name!=='Joueur')return player;
  for(let attempt=0;attempt<20;attempt++){
    const a=NAME_PARTS_A[Math.floor(Math.random()*NAME_PARTS_A.length)];
    const b=NAME_PARTS_B[Math.floor(Math.random()*NAME_PARTS_B.length)];
    const candidate=safeName(a+b+'_'+String(Math.floor(1000+Math.random()*9000)));
    const {data,error}=await supabase.from(TABLE).select('player_id').eq('name',candidate).maybeSingle();
    if(error)throw error;
    if(!data)return await putPlayer(playerId,{name:candidate});
  }
  return await putPlayer(playerId,{name:'Soldat_'+randomBytes(4).toString('hex').toUpperCase()});
}
const num=(v,min=0,max=1e9)=>Math.max(min,Math.min(max,Number.isFinite(+v)?+v:0));
const jsonError=(res,e,msg)=>{console.error(msg,e?.message||e);return res.status(500).json({error:msg})};
// Developer access is granted only to verified accounts listed in this server-side allowlist.
const DEVELOPER_EMAILS=new Set(String(process.env.DS_DEVELOPER_EMAILS||'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean));
async function getPlayer(id){const {data,error}=await supabase.from(TABLE).select('*').eq('player_id',safeId(id)).maybeSingle();if(error)throw error;return data}
async function putPlayer(id,patch){const player_id=safeId(id);if(!player_id)throw new Error('Identifiant joueur manquant');const c=await getPlayer(player_id);const row={player_id,name:c?.name||'Joueur',score:c?.score||0,wave:c?.wave||0,games:c?.games||0,kills:c?.kills||0,heads:c?.heads||0,hits:c?.hits||0,shots:c?.shots||0,dmg:c?.dmg||0,fav:c?.fav||'—',referral_code:c?.referral_code||null,pending_bonus:c?.pending_bonus||0,referred_by:c?.referred_by||null,...patch,updated_at:new Date().toISOString()};const {data,error}=await supabase.from(TABLE).upsert(row,{onConflict:'player_id'}).select('*').single();if(error)throw error;return data}
async function authenticatedUser(req,res){const a=req.headers.authorization||'';if(!a.startsWith('Bearer ')){res.status(401).json({error:'Aucun token fourni.'});return null}const {data,error}=await supabase.auth.getUser(a.slice(7));if(error||!data?.user){res.status(401).json({error:'Token invalide ou expiré.'});return null}return data.user}


// Agora Voice Chat — jetons RTC émis uniquement après authentification Supabase.
// L'App Certificate reste exclusivement dans les variables d'environnement Render.
app.post('/api/agora/token', rateLimit({windowMs:60000,max:20}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await authenticatedUser(req,res);
    if(!user) return;
    const appId = String(process.env.AGORA_APP_ID || 'a21afa951140483bae7b0d003ba6dd2f').trim();
    const appCertificate = String(process.env.AGORA_APP_CERTIFICATE || '').trim();
    if(!appCertificate) return res.status(503).json({error:'Le chat vocal Agora n’est pas encore configuré sur le serveur.'});
    if(!/^[0-9a-f]{32}$/i.test(appId)) return res.status(503).json({error:'Configuration Agora invalide.'});
    const requested = String(req.body?.channel || '').trim();
    if(!/^(?:match_[A-Za-z0-9_-]{1,40}|(?:team|clan)_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(requested)) return res.status(400).json({error:'Salon vocal invalide.'});
    const teamMatch = requested.match(/^(?:team|clan)_([0-9a-f-]{36})$/i);
    if(teamMatch){
      const {data:membership,error:membershipError} = await supabase.from('ds_team_members').select('team_id').eq('team_id',teamMatch[1]).eq('user_id',user.id).maybeSingle();
      if(membershipError) throw membershipError;
      if(!membership) return res.status(403).json({error:'Tu ne fais pas partie de cette équipe.'});
    }
    const channel = 'dustsiege_' + requested;
    const uid = createHash('sha256').update(String(user.id)).digest().readUInt32BE(0) || 1;
    const tokenLifetimeSeconds = 3600;
    const expireAt = Math.floor(Date.now()/1000) + tokenLifetimeSeconds;
    // agora-token 2.x expects relative lifetimes in seconds, not Unix timestamps.
    const token = RtcTokenBuilder.buildTokenWithUid(
      appId, appCertificate, channel, uid, RtcRole.PUBLISHER,
      tokenLifetimeSeconds, tokenLifetimeSeconds
    );
    res.json({appId,channel,uid,token,expireAt});
  } catch(e) {
    jsonError(res,e,'Impossible de créer le jeton vocal Agora.');
  }
});

// Activation des routes Amis & équipes
registerSocialRoutes(app, supabase, authenticatedUser);

app.get('/api/profil',async(req,res)=>{try{const u=await authenticatedUser(req,res);if(!u)return;const profile=await ensurePlayerProfile(u);const verified=!!u.email_confirmed_at;const developer=verified&&DEVELOPER_EMAILS.has(String(u.email||'').toLowerCase());const meta=u.user_metadata||{};res.setHeader('Cache-Control','no-store');res.json({message:'Accès autorisé !',userId:u.id,email:u.email,name:profile.name,pseudo:profile.name,avatar:meta.warworld_avatar||'🎖️',avatarCustom:meta.warworld_avatar_custom||{base:meta.warworld_avatar||'🎖️'},bio:meta.warworld_bio||'',developer,role:developer?'developer':'player'})}catch(e){jsonError(res,e,'Erreur interne du serveur.')}});

app.post('/api/marketing/login',rateLimit({windowMs:60000,max:5}),async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const email=String(req.body?.email||'').trim().toLowerCase();
    const password=String(req.body?.password||'');
    if(!email||!password)return res.status(400).json({error:'E-mail et mot de passe requis.'});
    const {data,error}=await authSupabase.auth.signInWithPassword({email,password});
    if(error||!data?.user||!data?.session)return res.status(401).json({error:'Identifiants incorrects.'});
    const user=data.user;
    if(!user.email_confirmed_at)return res.status(403).json({error:'Confirme d’abord ton adresse e-mail.'});
    if(!DEVELOPER_EMAILS.has(String(user.email||'').toLowerCase()))return res.status(403).json({error:'Ce compte n’a pas le rôle développeur Dust Siege.'});
    res.json({access_token:data.session.access_token,refresh_token:data.session.refresh_token,expires_at:data.session.expires_at||null,user:{email:user.email,role:'developer'}});
  }catch(e){jsonError(res,e,'Connexion au Centre Marketing impossible.')}
});
app.get('/api/marketing/overview',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const u=await authenticatedUser(req,res);if(!u)return;
    if(!u.email_confirmed_at||!DEVELOPER_EMAILS.has(String(u.email||'').toLowerCase()))return res.status(403).json({error:'Accès développeur requis.'});
    const [playersResult,topResult]=await Promise.all([
      supabase.from(TABLE).select('player_id,name,score,wave,games,kills,updated_at',{count:'exact'}).order('updated_at',{ascending:false}).limit(1000),
      supabase.from(TABLE).select('name,score,wave').order('score',{ascending:false}).limit(10)
    ]);
    if(playersResult.error)throw playersResult.error;
    if(topResult.error)throw topResult.error;
    const rows=playersResult.data||[],top=topResult.data||[];
    const cutoff=Date.now()-7*24*60*60*1000;
    const active7d=rows.filter(p=>p.updated_at&&Date.parse(p.updated_at)>=cutoff).length;
    const games=rows.reduce((n,p)=>n+Number(p.games||0),0);
    const kills=rows.reduce((n,p)=>n+Number(p.kills||0),0);
    res.json({
      generatedAt:new Date().toISOString(),
      totalPlayers:Number(playersResult.count??rows.length),
      sampledPlayers:rows.length,
      activePlayers7d:active7d,
      gamesInSample:games,
      killsInSample:kills,
      topPlayers:top.map(p=>({name:safeName(p.name),score:num(p.score),wave:num(p.wave)})),
      recentPlayers:rows.slice(0,10).map(p=>({name:safeName(p.name),score:num(p.score),wave:num(p.wave),updatedAt:p.updated_at||null}))
    });
  }catch(e){jsonError(res,e,'Impossible de charger les données du Centre Marketing.')}
});


// Console d'administration Dust Siege : lecture seule, réservée aux développeurs autorisés.
async function requireDeveloper(req,res){
  const user=await authenticatedUser(req,res);
  if(!user)return null;
  if(!user.email_confirmed_at||!DEVELOPER_EMAILS.has(String(user.email||'').toLowerCase())){
    res.status(403).json({error:'Accès développeur requis.'});
    return null;
  }
  return user;
}


// Creative Workshop submissions — player-owned maps, moderated before becoming public events.
const WW_CREATIVE_KINDS = new Set([
'wall','cover','crate','ramp','platform','sandbag','barrier','fence','gate','door','window','stairs','ladder','bridge','tower','watchtower','bunker','pillbox','barricade','checkpoint',
'road','asphalt','sidewalk','curb','concrete','metal_floor','wood_floor','gravel','sand','snow_patch','grass_patch','water_pool','pond','canal','rock','boulder','cliff','hill','tree','pine',
'bush','palm','dead_tree','log','stump','flower','cactus','lamp','streetlight','floodlight','spotlight','fire','smoke','campfire','torch','beacon','flag','flagpole','sign','billboard',
'bench','table','chair','bed','locker','shelf','desk','computer','radio','antenna','satellite','generator','fuel_tank','barrel','oil_drum','container','shipping_container','truck','jeep','tank','helicopter',
'plane_wreck','car_wreck','tire_stack','ammo_box','medical_box','weapon_rack','turret','watch_post','radar','crate_stack','pallet','pipe','vent','fan','air_conditioner','roof','awning','tent','camo_net','sand_dune','ice_block','statue','fountain','flag_marker','target','dummy'
]);
function validateCreativeBlueprint(value){
 if(!Array.isArray(value)||value.length>1000)throw new Error('La carte doit contenir au maximum 1 000 objets.');
 return value.map((o)=>{
  if(!o||!WW_CREATIVE_KINDS.has(String(o.kind)))throw new Error('Un objet de la carte est invalide.');
  const x=Number(o.x),z=Number(o.z),rot=Number(o.rot||0);
  if(!Number.isFinite(x)||!Number.isFinite(z)||!Number.isFinite(rot)||Math.abs(x)>55||Math.abs(z)>55)throw new Error('Position d’objet invalide.');
  return {kind:String(o.kind),x:Math.round(x*100)/100,z:Math.round(z*100)/100,rot:Math.round(rot*1000)/1000};
 });
}
app.post('/api/creative/maps',rateLimit({windowMs:60000,max:5}),async(req,res)=>{
 try{
  const user=await authenticatedUser(req,res);if(!user)return;
  const title=String(req.body?.title||'').trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,48);
  const description=String(req.body?.description||'').trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,500);
  if(title.length<3)return res.status(400).json({error:'Le nom de la carte doit contenir au moins 3 caractères.'});
  const mapData=validateCreativeBlueprint(req.body?.mapData);
  if(!mapData.length)return res.status(400).json({error:'Ajoute au moins un objet avant de proposer ta carte.'});
  const profile=await ensurePlayerProfile(user);
  const {data,error}=await supabase.from('ww_creative_maps').insert({owner_id:user.id,player_name:safeName(profile?.name),title,description,object_count:mapData.length,map_data:mapData,status:'pending'}).select('id,title,status,created_at').single();
  if(error)throw error;
  res.status(201).json({ok:true,map:data,message:'Carte envoyée à la modération.'});
 }catch(e){if(e.message?.includes('carte')||e.message?.includes('objet')||e.message?.includes('nom'))return res.status(400).json({error:e.message});jsonError(res,e,'Impossible d’envoyer la carte.')}
});
app.get('/api/creative/events',rateLimit({windowMs:60000,max:40}),async(req,res)=>{
 try{
  const {data,error}=await supabase.from('ww_creative_maps').select('id,title,event_title,description,player_name,object_count,event_starts_at,map_data').eq('status','event').order('event_starts_at',{ascending:true,nullsFirst:true}).limit(30);
  if(error)throw error;
  res.setHeader('Cache-Control','no-store');res.json({events:data||[]});
 }catch(e){jsonError(res,e,'Impossible de charger les événements créatifs.')}
});
app.get('/api/admin/creative/maps',async(req,res)=>{
 try{const admin=await requireDeveloper(req,res);if(!admin)return;
  const status=String(req.query.status||'all');
  let q=supabase.from('ww_creative_maps').select('id,owner_id,player_name,title,description,object_count,status,event_title,event_starts_at,created_at,map_data').order('created_at',{ascending:false}).limit(100);
  if(['pending','approved','rejected','event'].includes(status))q=q.eq('status',status);
  const {data,error}=await q;if(error)throw error;
  res.setHeader('Cache-Control','no-store');res.json({maps:data||[]});
 }catch(e){jsonError(res,e,'Impossible de charger les cartes proposées.')}
});
app.patch('/api/admin/creative/maps/:id',async(req,res)=>{
 try{const admin=await requireDeveloper(req,res);if(!admin)return;
  const id=String(req.params.id||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'Identifiant invalide.'});
  const status=String(req.body?.status||'');
  if(!['approved','rejected','event'].includes(status))return res.status(400).json({error:'Statut invalide.'});
  const patch={status,updated_at:new Date().toISOString()};
  if(status==='event'){
   const eventTitle=String(req.body?.eventTitle||'').trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,64);
   if(eventTitle.length<3)return res.status(400).json({error:'Le titre de l’événement est trop court.'});
   const starts=req.body?.eventStartsAt?new Date(req.body.eventStartsAt):null;
   if(starts&&!Number.isFinite(starts.getTime()))return res.status(400).json({error:'Date d’événement invalide.'});
   patch.event_title=eventTitle;patch.event_starts_at=starts?.toISOString()||null;
  }
  const {data,error}=await supabase.from('ww_creative_maps').update(patch).eq('id',id).select('id,title,status,event_title,event_starts_at').single();
  if(error)throw error;res.json({ok:true,map:data});
 }catch(e){jsonError(res,e,'Impossible de mettre à jour cette carte.')}
});

// Notifications en jeu et annonces de nouveautés par e-mail (opt-in).
registerNotificationRoutes(app, supabase, authenticatedUser, requireDeveloper, rateLimit);

const onlineSnapshot=()=>{
  const seen=new Map();
  for(const room of rooms.values()) for(const p of room.players.values()) {
    if(!p.uid||p.uid==='anon') continue;
    const row=seen.get(p.uid)||{userId:p.uid,name:safeName(p.name),rooms:[],connected:true};
    if(!row.rooms.includes(String(room.name||'').slice(0,60))) row.rooms.push(String(room.name||'').slice(0,60));
    seen.set(p.uid,row);
  }
  return [...seen.values()];
};

// Les e-mails ne sont révélés qu'après un choix explicite du joueur.
app.get('/api/player/email-consent',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const {data,error}=await supabase.from('ds_player_email_consents').select('share_email,consented_at').eq('user_id',user.id).maybeSingle();
    if(error)throw error;
    res.json({shareEmail:!!data?.share_email,consentedAt:data?.consented_at||null});
  }catch(e){jsonError(res,e,'Impossible de lire le choix de confidentialité.')}
});
app.put('/api/player/email-consent',rateLimit({windowMs:60000,max:8}),async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    if(!user.email_confirmed_at)return res.status(403).json({error:'Confirme ton adresse e-mail avant de modifier ce choix.'});
    if(typeof req.body?.shareEmail!=='boolean')return res.status(400).json({error:'Choix de partage invalide.'});
    const share_email=req.body.shareEmail;
    const {error}=await supabase.from('ds_player_email_consents').upsert({
      user_id:user.id,share_email,consented_at:share_email?new Date().toISOString():null,updated_at:new Date().toISOString()
    },{onConflict:'user_id'});
    if(error)throw error;
    res.json({ok:true,shareEmail:share_email});
  }catch(e){jsonError(res,e,'Impossible d’enregistrer le choix de confidentialité.')}
});

app.get('/api/admin/online',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const players=onlineSnapshot();
    if(!players.length)return res.json({items:[],total:0});
    const ids=players.map(p=>p.userId);
    const {data:consents,error}=await supabase.from('ds_player_email_consents').select('user_id,share_email,consented_at').in('user_id',ids);
    if(error)throw error;
    const opted=new Map((consents||[]).filter(c=>c.share_email).map(c=>[c.user_id,c]));
    const items=await Promise.all(players.map(async p=>{
      const consent=opted.get(p.userId);
      let email=null;
      if(consent){
        try{const {data}=await supabase.auth.admin.getUserById(p.userId);email=data?.user?.email||null}catch(e){console.warn('Lecture e-mail consentie impossible:',e?.message)}
      }
      return {...p,email,emailShared:!!consent};
    }));
    res.json({items,total:items.length,generatedAt:new Date().toISOString()});
  }catch(e){jsonError(res,e,'Impossible de charger les joueurs connectés.')}
});

app.get('/api/admin/messages',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const admin=await requireDeveloper(req,res);if(!admin)return;
    const limit=Math.min(100,Math.max(1,Math.floor(Number(req.query.limit)||50)));
    const {data,error}=await supabase.from('ds_admin_message_audit')
      .select('id,created_at,target_user_id,is_broadcast,message,recipient_count')
      .order('created_at',{ascending:false}).limit(limit);
    if(error)throw error;
    res.json({items:data||[],generatedAt:new Date().toISOString()});
  }catch(e){jsonError(res,e,'Impossible de charger l’historique des messages.')};
});

app.post('/api/admin/messages',rateLimit({windowMs:60000,max:20}),async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const admin=await requireDeveloper(req,res);if(!admin)return;
    const message=String(req.body?.message||'').replace(/[<>\x00-\x1f]/g,' ').trim().slice(0,500);
    const isBroadcast=req.body?.broadcast===true;
    const targetUserId=String(req.body?.targetUserId||'').trim();
    if(!message)return res.status(400).json({error:'Le message est vide.'});
    if(!isBroadcast&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetUserId))
      return res.status(400).json({error:'Choisis un joueur connecté ou une annonce globale.'});
    let recipients=0;
    for(const room of rooms.values()) for(const p of room.players.values()){
      if(isBroadcast||(p.uid&&p.uid===targetUserId)){
        send(p.ws,{t:'admin_message',message,createdAt:new Date().toISOString(),from:'DUST SIEGE'});
        recipients++;
      }
    }
    const {error}=await supabase.from('ds_admin_message_audit').insert({
      created_by:admin.id,target_user_id:isBroadcast?null:targetUserId,is_broadcast:isBroadcast,message,recipient_count:recipients
    });
    if(error)throw error;
    res.json({ok:true,recipientCount:recipients});
  }catch(e){jsonError(res,e,'Impossible d’envoyer le message.')}
});


// Historique des parties sur Render PostgreSQL.
// Seuls les résultats fournis par le client sont enregistrés ici : ils ne sont PAS des scores anti-triche certifiés.
app.get('/api/leaderboard', rateLimit({windowMs:60000,max:30}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    if(!renderPostgresReady()) return res.status(503).json({error:'La base Render PostgreSQL n’est pas encore configurée.'});
    const period = ['week','month','all'].includes(String(req.query.period)) ? String(req.query.period) : 'week';
    const limit = Math.floor(num(req.query.limit ?? 20, 1, 50));
    const results = await getLeaderboard(period, limit);
    const ids = results.map(row => row.user_id);
    let names = new Map();
    if(ids.length) {
      const {data,error} = await supabase.from(TABLE).select('player_id,name').in('player_id',ids);
      if(error) throw error;
      names = new Map((data||[]).map(p => [p.player_id,safeName(p.name)]));
    }
    res.json({
      period,
      trust:'client-reported',
      items:results.map((row,index)=>({
        rank:index+1,
        name:names.get(row.user_id)||'Joueur',
        score:Number(row.total_score||0),
        kills:Number(row.total_kills||0),
        matches:Number(row.matches||0)
      }))
    });
  } catch(e) { jsonError(res,e,'Impossible de charger le classement en ligne.'); }
});

app.get('/api/matches/history', async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await authenticatedUser(req,res); if(!user) return;
    if(!renderPostgresReady()) return res.status(503).json({error:'La base Render PostgreSQL n’est pas encore configurée.'});
    const limit = Math.floor(num(req.query.limit ?? 20, 1, 50));
    const items = await getMatchHistory(user.id, limit);
    res.json({items, storage:'render-postgres'});
  } catch(e) { jsonError(res,e,'Impossible de charger l’historique des parties.'); }
});

app.post('/api/matches', rateLimit({windowMs:60000,max:10}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await authenticatedUser(req,res); if(!user) return;
    if(!renderPostgresReady()) return res.status(503).json({error:'La base Render PostgreSQL n’est pas encore configurée.'});
    const mode = String(req.body?.mode || '').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,24);
    if(!mode) return res.status(400).json({error:'Mode de jeu invalide.'});
    const result = await recordMatch(user.id, {
      mode,
      score: Math.floor(num(req.body?.score,0,10000000)),
      wave: Math.floor(num(req.body?.wave,0,10000)),
      kills: Math.floor(num(req.body?.kills,0,100000)),
      durationSeconds: Math.floor(num(req.body?.durationSeconds,0,21600))
    });
    res.status(201).json({ok:true,match:result,trust:'client-reported'});
  } catch(e) { jsonError(res,e,'Impossible d’enregistrer la partie.'); }
});

app.get('/api/admin/database/overview', async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await requireDeveloper(req,res); if(!user) return;
    if(!renderPostgresReady()) return res.status(503).json({error:'La base Render PostgreSQL n’est pas encore configurée.'});
    res.json(await getMatchMetrics());
  } catch(e) { jsonError(res,e,'Impossible de charger les statistiques de la base.'); }
});

app.get('/api/admin/overview',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const [countResult,playersResult,topResult]=await Promise.all([
      supabase.from(TABLE).select('player_id',{count:'exact',head:true}),
      supabase.from(TABLE).select('player_id,name,score,wave,games,kills,updated_at').order('updated_at',{ascending:false}).limit(1000),
      supabase.from(TABLE).select('name,score,wave').order('score',{ascending:false}).limit(8)
    ]);
    if(countResult.error)throw countResult.error;
    if(playersResult.error)throw playersResult.error;
    if(topResult.error)throw topResult.error;
    const rows=playersResult.data||[];
    const cutoff=Date.now()-7*24*60*60*1000;
    const onlineRooms=Array.from(rooms.values());
    const onlinePlayers=onlineRooms.reduce((n,r)=>n+r.players.size,0);
    res.json({
      generatedAt:new Date().toISOString(),
      totalPlayers:Number(countResult.count??0),
      sampledPlayers:rows.length,
      activePlayers7d:rows.filter(p=>p.updated_at&&Date.parse(p.updated_at)>=cutoff).length,
      gamesInSample:rows.reduce((n,p)=>n+Number(p.games||0),0),
      killsInSample:rows.reduce((n,p)=>n+Number(p.kills||0),0),
      onlinePlayers,
      activeRooms:onlineRooms.length,
      topPlayers:(topResult.data||[]).map(p=>({name:safeName(p.name),score:num(p.score),wave:num(p.wave)})),
      recentPlayers:rows.slice(0,8).map(p=>({name:safeName(p.name),score:num(p.score),wave:num(p.wave),updatedAt:p.updated_at||null}))
    });
  }catch(e){jsonError(res,e,'Impossible de charger le tableau de bord administrateur.')}
});

app.get('/api/admin/players',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const q=String(req.query.q||'').replace(/[^a-zA-Z0-9 _.-]/g,'').trim().slice(0,50);
    const limit=Math.floor(num(req.query.limit??25,1,50));
    const offset=Math.floor(num(req.query.offset??0,0,100000));
    let query=supabase.from(TABLE)
      .select('player_id,name,score,wave,games,kills,heads,hits,shots,dmg,updated_at',{count:'exact'})
      .order('updated_at',{ascending:false})
      .range(offset,offset+limit-1);
    if(q)query=query.or(`name.ilike.%${q}%,player_id.ilike.%${q}%`);
    const {data,error,count}=await query;
    if(error)throw error;
    res.json({items:(data||[]).map(p=>({
      playerId:safeId(p.player_id),name:safeName(p.name),score:num(p.score),wave:num(p.wave),
      games:num(p.games),kills:num(p.kills),heads:num(p.heads),hits:num(p.hits),shots:num(p.shots),
      damage:num(p.dmg),updatedAt:p.updated_at||null
    })),total:Number(count??0),limit,offset});
  }catch(e){jsonError(res,e,'Impossible de charger la liste des joueurs.')}
});

app.get('/api/admin/live',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const active=Array.from(rooms.values()).map(r=>({
      room:String(r.name||'').slice(0,60),
      mode:r.arena?'Arène':'Coopération',
      players:r.players.size,
      wave:r.arena?num(r.wave):null
    }));
    res.json({ok:true,websocket:true,activeRooms:active.length,onlinePlayers:active.reduce((n,r)=>n+r.players,0),rooms:active});
  }catch(e){jsonError(res,e,'Impossible de lire l’état des serveurs.')}
});


// Codes de récompense privés : seuls les développeurs autorisés peuvent créer et utiliser leurs propres codes.
function normalizeAdminRewardCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40);
}

app.get('/api/admin/codes', async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await requireDeveloper(req,res); if(!user) return;
    const [saveResult,codesResult,redemptionsResult] = await Promise.all([
      supabase.from('game_saves').select('data').eq('user_id',user.id).maybeSingle(),
      supabase.from('ds_admin_reward_codes')
        .select('id,code_hint,reward_type,reward_amount,max_uses,used_count,expires_at,created_at')
        .eq('created_by',user.id).order('created_at',{ascending:false}).limit(30),
      supabase.from('ds_admin_reward_redemptions')
        .select('id,code_id,reward_type,reward_amount,new_balance,redeemed_at')
        .eq('user_id',user.id).order('redeemed_at',{ascending:false}).limit(30)
    ]);
    if(saveResult.error) throw saveResult.error;
    if(codesResult.error) throw codesResult.error;
    if(redemptionsResult.error) throw redemptionsResult.error;
    const data = saveResult.data?.data || {};
    res.json({
      hasSave:!!saveResult.data,
      wallet:{bank:num(data.bank),xp:num(data.xp)},
      codes:codesResult.data||[],
      redemptions:redemptionsResult.data||[]
    });
  } catch(e) { jsonError(res,e,'Impossible de charger les codes privés.'); }
});

app.post('/api/admin/codes/create', rateLimit({windowMs:60000,max:10}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await requireDeveloper(req,res); if(!user) return;
    const supplied = normalizeAdminRewardCode(req.body?.code);
    const code = supplied || ('DS-' + randomBytes(6).toString('hex').toUpperCase());
    if(code.length < 6) return res.status(400).json({error:'Le code doit contenir au moins 6 caractères.'});
    const rewardType = String(req.body?.rewardType||'bank');
    if(!['bank','xp'].includes(rewardType)) return res.status(400).json({error:'Type de récompense invalide.'});
    const rewardAmount = Math.floor(num(req.body?.amount,1,1000000000));
    if(rewardAmount < 1) return res.status(400).json({error:'La récompense doit être supérieure à zéro.'});
    const maxUses = Math.floor(num(req.body?.maxUses,1,100));
    let expiresAt = null;
    if(req.body?.expiresAt) {
      const ms = Date.parse(req.body.expiresAt);
      if(!Number.isFinite(ms) || ms <= Date.now()) return res.status(400).json({error:'La date d’expiration doit être dans le futur.'});
      expiresAt = new Date(ms).toISOString();
    }
    const codeHash = createHash('sha256').update(code,'utf8').digest('hex');
    const codeHint = code.length > 4 ? code.slice(0,2) + '•••' + code.slice(-2) : '••••';
    const {data,error} = await supabase.from('ds_admin_reward_codes').insert({
      code_hash:codeHash,code_hint:codeHint,reward_type:rewardType,reward_amount:rewardAmount,
      max_uses:maxUses,expires_at:expiresAt,created_by:user.id
    }).select('id,code_hint,reward_type,reward_amount,max_uses,used_count,expires_at,created_at').single();
    if(error) {
      if(error.code === '23505') return res.status(409).json({error:'Ce code existe déjà. Choisis-en un autre.'});
      throw error;
    }
    res.status(201).json({ok:true,code,item:data});
  } catch(e) { jsonError(res,e,'Impossible de créer ce code de récompense.'); }
});

app.post('/api/admin/codes/redeem', rateLimit({windowMs:60000,max:10}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await requireDeveloper(req,res); if(!user) return;
    const code = normalizeAdminRewardCode(req.body?.code);
    if(code.length < 6) return res.status(400).json({error:'Saisis un code valide.'});
    const codeHash = createHash('sha256').update(code,'utf8').digest('hex');
    const {data,error} = await supabase.rpc('ds_admin_redeem_reward_code',{
      p_code_hash:codeHash,p_user_id:user.id
    });
    if(error) throw error;
    if(!data?.ok) return res.status(400).json({error:data?.error||'Ce code ne peut pas être utilisé.'});
    res.json(data);
  } catch(e) { jsonError(res,e,'Impossible d’activer cette récompense.'); }
});

/* Récompenses promotionnelles utilisables par les joueurs connectés, avec les mêmes codes que la console. */
app.post('/api/player/codes/redeem',rateLimit({windowMs:60000,max:8}),async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const code=normalizeAdminRewardCode(req.body?.code);
    if(code.length<6)return res.status(400).json({error:'Saisis un code valide.'});
    const codeHash=createHash('sha256').update(code,'utf8').digest('hex');
    const {data,error}=await supabase.rpc('ds_admin_redeem_reward_code',{p_code_hash:codeHash,p_user_id:user.id});
    if(error)throw error;
    if(!data?.ok)return res.status(400).json({error:data?.error||'Ce code ne peut pas être utilisé.'});
    res.json({ok:true,...data});
  }catch(e){jsonError(res,e,'Impossible d’activer ce code.')}
});

/* Avis des joueurs : enregistrés côté serveur et consultables dans Command Center. */
app.post('/api/player/feedback',rateLimit({windowMs:60000,max:5}),async(req,res)=>{
  try{
    const user=await authenticatedUser(req,res);if(!user)return;
    const category=String(req.body?.category||'suggestion').trim().slice(0,32);
    const message=String(req.body?.message||'').trim().slice(0,2000);
    if(!['suggestion','bug','balance','other'].includes(category))return res.status(400).json({error:'Catégorie invalide.'});
    if(message.length<8)return res.status(400).json({error:'Écris au moins 8 caractères.'});
    const {data,error}=await supabase.from('ds_player_feedback').insert({user_id:user.id,category,message,status:'new'}).select('id,created_at').single();
    if(error)throw error;
    res.status(201).json({ok:true,id:data.id,createdAt:data.created_at});
  }catch(e){jsonError(res,e,'Impossible d’envoyer ton commentaire.')}
});
app.get('/api/admin/player-feedback',async(req,res)=>{
  try{
    const user=await requireDeveloper(req,res);if(!user)return;
    const {data,error}=await supabase.from('ds_player_feedback').select('id,user_id,category,message,status,created_at').order('created_at',{ascending:false}).limit(100);
    if(error)throw error;
    res.json({items:data||[]});
  }catch(e){jsonError(res,e,'Impossible de charger les commentaires des joueurs.')}
});

/* Rotation boutique : les fenêtres de dates rendent les nouveautés visibles automatiquement. */
app.get('/api/admin/shop/rotation',async(req,res)=>{
  try{
    const user=await requireDeveloper(req,res);if(!user)return;
    const {data,error}=await supabase.from('ww_shop_catalog').select('id,name,description,category,price_credits,active,starts_at,ends_at,rotation_group,sort_order,featured').order('sort_order',{ascending:true}).limit(200);
    if(error)throw error;
    res.json({items:data||[],rotationDays:7});
  }catch(e){jsonError(res,e,'Impossible de charger la programmation de la boutique.')}
});
app.patch('/api/admin/shop/rotation',rateLimit({windowMs:60000,max:30}),async(req,res)=>{
  try{
    const user=await requireDeveloper(req,res);if(!user)return;
    const id=String(req.body?.itemId||'').trim().slice(0,80);
    if(!/^[a-z0-9-]{2,80}$/i.test(id))return res.status(400).json({error:'Article invalide.'});
    const parseDate=value=>{if(value===null||value===''||value===undefined)return null;const d=new Date(value);if(!Number.isFinite(d.getTime()))throw new Error('Date de rotation invalide.');return d.toISOString()};
    const startsAt=parseDate(req.body?.startsAt);
    const requestedEnd=parseDate(req.body?.endsAt);
    const endsAt=requestedEnd||(startsAt?new Date(new Date(startsAt).getTime()+7*24*60*60*1000).toISOString():null);
    const patch={starts_at:startsAt,ends_at:endsAt,rotation_group:'weekly',sort_order:Math.max(0,Math.min(9999,Math.floor(Number(req.body?.sortOrder)||0))),featured:!!req.body?.featured};
    if(patch.starts_at&&patch.ends_at&&new Date(patch.ends_at)<=new Date(patch.starts_at))return res.status(400).json({error:'La fin doit être après le début.'});
    const {data,error}=await supabase.from('ww_shop_catalog').update(patch).eq('id',id).select('id,name,starts_at,ends_at,rotation_group,sort_order,featured').maybeSingle();
    if(error)throw error;
    if(!data)return res.status(404).json({error:'Article introuvable.'});
    res.json({ok:true,item:data});
  }catch(e){jsonError(res,e,'Impossible d’enregistrer la rotation.')}
});


/* Admin expansion: read-only analytics, economy, tournaments and private developer sandbox. */
app.get('/api/admin/economy',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const [players,saves]=await Promise.all([
      supabase.from(TABLE).select('player_id,name,score,games,kills,updated_at').order('score',{ascending:false}).limit(1000),
      supabase.from('game_saves').select('user_id,data,updated_at').limit(1000)
    ]);
    if(players.error)throw players.error;
    if(saves.error)throw saves.error;
    const rows=saves.data||[];
    const totals=rows.reduce((a,r)=>{const d=r.data||{};a.bank+=num(d.bank);a.xp+=num(d.xp);a.withSave++;return a},{bank:0,xp:0,withSave:0});
    res.json({sampledSaves:rows.length,sampledPlayers:(players.data||[]).length,...totals,topPlayers:(players.data||[]).slice(0,10).map(p=>({name:safeName(p.name),score:num(p.score),games:num(p.games),kills:num(p.kills)}))});
  }catch(e){jsonError(res,e,'Impossible de charger les statistiques économiques.')}
});
app.get('/api/admin/tournaments',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const {data,error}=await supabase.from('game_scores').select('id,name,score,wave,updated_at').order('score',{ascending:false}).limit(50);
    if(error)throw error;
    res.json({items:(data||[]).map(p=>({id:safeId(p.id),name:safeName(p.name),score:num(p.score),wave:num(p.wave),updatedAt:p.updated_at||null})),source:'game_scores'});
  }catch(e){jsonError(res,e,'Impossible de charger le classement des tournois.')}
});
app.get('/api/admin/diagnostics',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const [players,saves]=await Promise.all([
      supabase.from(TABLE).select('player_id',{count:'exact',head:true}),
      supabase.from('game_saves').select('user_id',{count:'exact',head:true})
    ]);
    if(players.error)throw players.error;
    if(saves.error)throw saves.error;
    res.json({ok:true,api:'operational',database:'operational',websocket:'operational',playerRecords:Number(players.count||0),saveRecords:Number(saves.count||0),activeRooms:rooms.size,onlinePlayers:Array.from(rooms.values()).reduce((n,r)=>n+r.players.size,0),checkedAt:new Date().toISOString(),version:'admin-expansion-1'});
  }catch(e){jsonError(res,e,'Diagnostic indisponible.')}
});
app.get('/api/admin/godmode',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const {data,error}=await supabase.from('game_saves').select('data,updated_at').eq('user_id',user.id).maybeSingle();
    if(error)throw error;
    const save=data?.data||{};
    res.json({role:'developer',email:user.email,userId:user.id,hasSave:!!data,wallet:{bank:num(save.bank),xp:num(save.xp)},saveUpdatedAt:data?.updated_at||null,productionWritesEnabled:false});
  }catch(e){jsonError(res,e,'Impossible de charger le mode Dieu.')}
});


/* Vérification des intégrations : aucun secret ni valeur d'environnement n'est renvoyé au navigateur. */
app.get('/api/admin/integrations',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await requireDeveloper(req,res);if(!user)return;
    const [players,saves,frontend,gameRepo,serverRepo]=await Promise.allSettled([
      supabase.from(TABLE).select('player_id',{count:'exact',head:true}),
      supabase.from('game_saves').select('user_id',{count:'exact',head:true}),
      fetch('https://dust-siege-game-v9.onrender.com/',{signal:AbortSignal.timeout(7000)}),
      fetch('https://api.github.com/repos/Boubaa86/Dust-siege-FPS/commits/main',{headers:{'Accept':'application/vnd.github+json','User-Agent':'DustSiegeAdmin'},signal:AbortSignal.timeout(7000)}),
      fetch('https://api.github.com/repos/Boubaa86/dust-siege-server/commits/main',{headers:{'Accept':'application/vnd.github+json','User-Agent':'DustSiegeAdmin'},signal:AbortSignal.timeout(7000)})
    ]);
    const status=(r)=>r.status==='fulfilled';
    const parseCommit=async r=>{
      if(!status(r)||!r.value.ok)return {connected:false};
      const j=await r.value.json();
      return {connected:true,sha:String(j.sha||'').slice(0,12),message:String(j.commit?.message||'').slice(0,100),date:j.commit?.committer?.date||null,url:j.html_url||null};
    };
    const [gameCommit,serverCommit]=await Promise.all([parseCommit(gameRepo),parseCommit(serverRepo)]);
    res.json({
      checkedAt:new Date().toISOString(),
      api:{connected:true,url:'https://dust-siege-server-1.onrender.com/health'},
      supabase:{connected:status(players)&&!players.value.error&&status(saves)&&!saves.value.error,players:status(players)&&!players.value.error?Number(players.value.count||0):null,saves:status(saves)&&!saves.value.error?Number(saves.value.count||0):null},
      render:{backend:'connected',frontend:status(frontend)&&frontend.value.ok,frontendStatus:status(frontend)?frontend.value.status:null,frontendUrl:'https://dust-siege-game-v9.onrender.com',backendUrl:'https://dust-siege-server-1.onrender.com'},
      github:{game:gameCommit,server:serverCommit}
    });
  }catch(e){jsonError(res,e,'Impossible de vérifier les intégrations.')}
});

app.get('/api/sauvegarde',async(req,res)=>{try{const u=await authenticatedUser(req,res);if(!u)return;const {data,error}=await supabase.from('game_saves').select('data, updated_at').eq('user_id',u.id).maybeSingle();if(error)throw error;res.json({data:data?.data||{},updated_at:data?.updated_at||null})}catch(e){jsonError(res,e,'Impossible de charger la sauvegarde.')}});
app.put('/api/sauvegarde',async(req,res)=>{try{const u=await authenticatedUser(req,res);if(!u)return;const d=req.body?.data;if(!d||typeof d!=='object'||Array.isArray(d))return res.status(400).json({error:'Données de sauvegarde invalides.'});const {data:existing,error:readError}=await supabase.from('game_saves').select('data').eq('user_id',u.id).maybeSingle();if(readError)throw readError;const current=existing?.data&&typeof existing.data==='object'&&!Array.isArray(existing.data)?existing.data:{};const merged=current.unityNative&&typeof current.unityNative==='object'&&!Array.isArray(current.unityNative)?{...d,unityNative:current.unityNative}:d;const {error}=await supabase.from('game_saves').upsert({user_id:u.id,data:merged,updated_at:new Date().toISOString()},{onConflict:'user_id'});if(error)throw error;res.json({ok:true})}catch(e){jsonError(res,e,'Impossible d’enregistrer la sauvegarde.')}});
/* Native Unity client progress is stored in its own namespace.
   This deliberately preserves the browser game's existing save fields. */
app.get('/api/unity/progress',async(req,res)=>{
  try{
    const u=await authenticatedUser(req,res);if(!u)return;
    const {data,error}=await supabase.from('game_saves').select('data, updated_at').eq('user_id',u.id).maybeSingle();
    if(error)throw error;
    const current=data?.data&&typeof data.data==='object'&&!Array.isArray(data.data)?data.data:{};
    const progress=current.unityNative&&typeof current.unityNative==='object'&&!Array.isArray(current.unityNative)?current.unityNative:{};
    res.setHeader('Cache-Control','no-store');
    res.json({data:progress,updated_at:data?.updated_at||null});
  }catch(e){jsonError(res,e,'Impossible de charger la progression Unity.')}
});
app.put('/api/unity/progress',rateLimit({windowMs:60000,max:30}),async(req,res)=>{
  try{
    const u=await authenticatedUser(req,res);if(!u)return;
    const input=req.body?.data;
    if(!input||typeof input!=='object'||Array.isArray(input))return res.status(400).json({error:'Progression Unity invalide.'});
    const number=(value,max)=>Math.max(0,Math.min(max,Math.floor(Number(value)||0)));
    const progress={
      bank:number(input.bank,1000000000),
      xp:number(input.xp,1000000000),
      kills:number(input.kills,1000000000),
      bestWave:number(input.bestWave,1000000)
    };
    const {data:existing,error:readError}=await supabase.from('game_saves').select('data').eq('user_id',u.id).maybeSingle();
    if(readError)throw readError;
    const current=existing?.data&&typeof existing.data==='object'&&!Array.isArray(existing.data)?existing.data:{};
    const merged={...current,unityNative:progress};
    const {error}=await supabase.from('game_saves').upsert({user_id:u.id,data:merged,updated_at:new Date().toISOString()},{onConflict:'user_id'});
    if(error)throw error;
    res.json({ok:true,data:progress});
  }catch(e){jsonError(res,e,'Impossible d’enregistrer la progression Unity.')}
});
app.post('/score',async(req,res)=>{try{const id=safeId(req.body?.id);if(!id)return res.status(400).json({error:'Identifiant joueur manquant.'});const old=await getPlayer(id),score=Math.floor(num(req.body?.score)),wave=Math.floor(num(req.body?.wave,0,10000));const p=await putPlayer(id,{name:safeName(req.body?.name),score:Math.max(old?.score||0,score),wave:Math.max(old?.wave||0,wave),games:(old?.games||0)+1});res.json({ok:true,score:p.score,wave:p.wave})}catch(e){jsonError(res,e,'Impossible d’enregistrer le score. Vérifie la table Dust Siege dans Supabase.')}});
app.get('/top',async(_req,res)=>{try{const {data,error}=await supabase.from(TABLE).select('name, score, wave').order('score',{ascending:false}).limit(20);if(error)throw error;res.json((data||[]).map(p=>({n:p.name||'Joueur',s:p.score||0,w:p.wave||0})))}catch(e){jsonError(res,e,'Impossible de charger le classement.')}});
app.get('/tournoi',async(_req,res)=>{try{const now=new Date(),start=new Date(now);start.setUTCHours(0,0,0,0);start.setUTCDate(start.getUTCDate()-((start.getUTCDay()+6)%7));const end=new Date(start);end.setUTCDate(end.getUTCDate()+7);const {data,error}=await supabase.from(TABLE).select('name, score, wave, updated_at').gte('updated_at',start.toISOString()).lt('updated_at',end.toISOString()).order('score',{ascending:false}).limit(20);if(error)throw error;res.json({endsIn:Math.max(0,end-now),list:(data||[]).map(p=>({n:p.name||'Joueur',s:p.score||0,w:p.wave||0}))})}catch(e){jsonError(res,e,'Impossible de charger le tournoi.')}});
app.get('/stats',async(req,res)=>{try{const p=await getPlayer(req.query.id);if(!p)return res.json({games:0,kills:0,heads:0,acc:0,hits:0,shots:0,dmg:0,best:0,wave:0,fav:'—',tier:'Recrue',r:0});const r=Math.floor((p.score||0)/100),tiers=['Recrue','Soldat','Vétéran','Élite','Légende'];res.json({games:p.games||0,kills:p.kills||0,heads:p.heads||0,hits:p.hits||0,shots:p.shots||0,acc:p.shots?Math.round((p.hits||0)/p.shots*100):0,dmg:p.dmg||0,best:p.score||0,wave:p.wave||0,fav:p.fav||'—',tier:tiers[Math.min(4,Math.floor(r/100))],r})}catch(e){jsonError(res,e,'Impossible de charger les statistiques.')}});
app.get('/shop',async(_req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const now=new Date().toISOString();
    const {data,error}=await supabase.from('ww_shop_catalog')
      .select('id,name,description,category,price_credits,item_data,starts_at,ends_at,rotation_group,sort_order,featured')
      .eq('active',true).or('starts_at.is.null,starts_at.lte.'+now)
      .or('ends_at.is.null,ends_at.gt.'+now)
      .order('featured',{ascending:false}).order('sort_order',{ascending:true}).order('price_credits',{ascending:true});
    if(error)throw error;
    res.json({offers:(data||[]).map(item=>({
      id:item.id,name:item.name,description:item.description,
      category:item.category,price:item.price_credits,itemData:item.item_data||{},
      startsAt:item.starts_at||null,endsAt:item.ends_at||null,
      rotationGroup:item.rotation_group||'weekly',featured:!!item.featured
    })),rotation:{days:7,checkedAt:now}});
  }catch(e){jsonError(res,e,'Impossible de charger la boutique WARWORLD.')}
});
app.get('/api/shop/purchases',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const {data,error}=await supabase.from('ww_shop_purchases')
      .select('item_id,item_name,price_credits,created_at')
      .eq('user_id',user.id).order('created_at',{ascending:false});
    if(error)throw error;
    const purchases=data||[];
    const ids=[...new Set(purchases.map(item=>item.item_id))];
    let metadata={};
    if(ids.length){
      const catalog=await supabase.from('ww_shop_catalog').select('id,category,item_data').in('id',ids);
      if(catalog.error)throw catalog.error;
      metadata=Object.fromEntries((catalog.data||[]).map(item=>[item.id,item]));
    }
    res.json({items:purchases.map(item=>({
      id:item.item_id,name:item.item_name,price:item.price_credits,purchasedAt:item.created_at,
      category:metadata[item.item_id]?.category||null,itemData:metadata[item.item_id]?.item_data||{}
    }))});
  }catch(e){jsonError(res,e,'Impossible de charger ta collection.')}
});
app.post('/api/shop/purchase',rateLimit({windowMs:60000,max:12}),async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const itemId=String(req.body?.itemId||'').trim().slice(0,80);
    if(!/^[a-z0-9-]{2,80}$/i.test(itemId))return res.status(400).json({error:'Article invalide.'});
    const {data,error}=await supabase.rpc('ww_purchase_shop_item',{p_user_id:user.id,p_item_id:itemId});
    if(error)throw error;
    if(data?.ok)return res.json(data);
    const messages={
      ALREADY_OWNED:'Tu possèdes déjà cet article.',
      INSUFFICIENT_CREDITS:'Tu n’as pas assez de crédits.',
      ITEM_UNAVAILABLE:'Cet article n’est plus disponible.'
    };
    const code=String(data?.code||'PURCHASE_FAILED');
    return res.status(code==='INSUFFICIENT_CREDITS'?409:code==='ALREADY_OWNED'?409:400)
      .json({ok:false,code,error:messages[code]||'Achat impossible.',balance:data?.balance});
  }catch(e){jsonError(res,e,'Impossible de finaliser cet achat.')}
});app.get('/replay',(_req,res)=>res.json({frames:[]}));
app.post('/reg',async(req,res)=>{try{const id=safeId(req.body?.id);if(!id)return res.status(400).json({error:'Identifiant joueur manquant.'});let p=await getPlayer(id);if(!p?.referral_code)p=await putPlayer(id,{name:safeName(req.body?.name),referral_code:'AMI-'+randomBytes(3).toString('hex').toUpperCase()});res.json({code:p.referral_code})}catch(e){jsonError(res,e,'Impossible de créer le code de parrainage.')}});
app.post('/ref',async(req,res)=>{try{const id=safeId(req.body?.id),code=String(req.body?.code||'').trim().toUpperCase();if(!id||!code)return res.status(400).json({ok:false,err:'Code ou joueur manquant.'});const {data:ref,error}=await supabase.from(TABLE).select('player_id,pending_bonus').eq('referral_code',code).maybeSingle();if(error)throw error;if(!ref)return res.json({ok:false,err:'Code invalide.'});if(ref.player_id===id)return res.json({ok:false,err:'Tu ne peux pas utiliser ton propre code.'});const me=await getPlayer(id);if(me?.referred_by)return res.json({ok:false,err:'Tu as déjà utilisé un code.'});await putPlayer(ref.player_id,{pending_bonus:(ref.pending_bonus||0)+1000});await putPlayer(id,{referred_by:ref.player_id});res.json({ok:true,bonus:1000})}catch(e){jsonError(res,e,'Impossible de valider le parrainage.')}});
app.get('/claim',async(req,res)=>{try{const id=safeId(req.query.id),p=await getPlayer(id);if(!p)return res.json({pending:0});const pending=p.pending_bonus||0;if(pending>0)await putPlayer(id,{pending_bonus:0});res.json({pending})}catch(e){jsonError(res,e,'Impossible de récupérer le bonus.')}});

// Arène autoritaire : mouvement, ennemis, tirs et dégâts calculés côté serveur.
const rooms=new Map(),send=(ws,d)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(d))},broadcast=(r,d)=>{for(const p of r.players.values())send(p.ws,d)};

app.get('/api/public/missions',async(_req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const {data,error}=await supabase.from('ww_missions').select('id,title,description,mode,map_name,objective,config,status,updated_at').in('status',['ready','live']).order('updated_at',{ascending:false}).limit(100);
    if(error)throw error;
    res.json({items:data||[]});
  }catch(e){jsonError(res,e,'Impossible de charger le catalogue de missions.')}
});
app.get('/api/public/tournaments',async(_req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const [tournaments,entries]=await Promise.all([
      supabase.from('ds_community_tournaments').select('id,title,description,game_mode,starts_at,max_players,status,map_name,rules,results,result_published_at').in('status',['open','full','finished']).order('starts_at',{ascending:true}).limit(100),
      supabase.from('ds_community_tournament_entries').select('tournament_id').limit(5000)
    ]);
    if(tournaments.error)throw tournaments.error;if(entries.error)throw entries.error;
    const counts={};for(const e of entries.data||[])counts[e.tournament_id]=(counts[e.tournament_id]||0)+1;
    res.json({items:(tournaments.data||[]).map(t=>({...t,registeredCount:counts[t.id]||0}))});
  }catch(e){jsonError(res,e,'Impossible de charger les tournois.')}
});
app.post('/api/tournaments/:id/register',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const id=String(req.params.id||'');
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'Tournoi invalide.'});
    const response=await fetch(String(process.env.SUPABASE_URL).replace(/\/+$/,'')+'/rest/v1/rpc/register_ds_tournament',{
      method:'POST',headers:{apikey:process.env.SUPABASE_SERVICE_ROLE_KEY,Authorization:'Bearer '+String(req.headers.authorization||'').slice(7),'Content-Type':'application/json'},
      body:JSON.stringify({p_tournament_id:id}),signal:AbortSignal.timeout(12000)
    });
    if(!response.ok){const detail=await response.text();return res.status(409).json({error:detail.includes('TOURNAMENT_FULL')?'Tournoi complet.':detail.includes('TOURNAMENT_NOT_OPEN')?'Inscriptions fermées.':'Inscription refusée.'});}
    res.json({ok:true});
  }catch(e){jsonError(res,e,'Impossible de s’inscrire au tournoi.')}
});
app.delete('/api/tournaments/:id/register',async(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res);if(!user)return;
    const id=String(req.params.id||'');
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return res.status(400).json({error:'Tournoi invalide.'});
    const response=await fetch(String(process.env.SUPABASE_URL).replace(/\/+$/,'')+'/rest/v1/rpc/unregister_ds_tournament',{
      method:'POST',headers:{apikey:process.env.SUPABASE_SERVICE_ROLE_KEY,Authorization:'Bearer '+String(req.headers.authorization||'').slice(7),'Content-Type':'application/json'},
      body:JSON.stringify({p_tournament_id:id}),signal:AbortSignal.timeout(12000)
    });
    if(!response.ok)return res.status(409).json({error:'Annulation refusée.'});
    res.json({ok:true});
  }catch(e){jsonError(res,e,'Impossible d’annuler l’inscription.')}
});


app.get('/api/public/analytics',async(_req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store');
    const [players,saves,matchMetrics,topRows]=await Promise.all([
      supabase.from(TABLE).select('player_id',{count:'exact',head:true}),
      supabase.from('game_saves').select('data').limit(2000),
      renderPostgresReady()?getMatchMetrics():Promise.resolve(null),
      renderPostgresReady()?getLeaderboard('week',10):Promise.resolve([])
    ]);
    if(players.error)throw players.error;
    if(saves.error)throw saves.error;
    const saveRows=saves.data||[];
    const economy=saveRows.reduce((a,r)=>{const d=r.data||{};a.virtualCurrency+=num(d.bank);a.xp+=num(d.xp);return a},{virtualCurrency:0,xp:0});
    const names=new Map();
    const ids=(topRows||[]).map(r=>r.user_id);
    if(ids.length){const p=await supabase.from(TABLE).select('player_id,name').in('player_id',ids);if(p.error)throw p.error;for(const row of p.data||[])names.set(row.player_id,safeName(row.name));}
    const onlinePlayers=[...rooms.values()].reduce((n,r)=>n+r.players.size,0);
    res.json({
      ok:true,generatedAt:new Date().toISOString(),
      totalPlayers:Number(players.count||0),onlinePlayers,activeRooms:rooms.size,
      arenaRooms:[...rooms.values()].filter(r=>r.arena).length,
      coopRooms:[...rooms.values()].filter(r=>!r.arena).length,
      matches:matchMetrics?.totalMatches??null,matchesLast24h:matchMetrics?.matchesLast24h??null,
      matchModes:matchMetrics?.modes||[],
      topPlayers:(topRows||[]).map((r,i)=>({rank:i+1,name:names.get(r.user_id)||'Joueur',score:Number(r.total_score||0),kills:Number(r.total_kills||0),matches:Number(r.matches||0)})),
      economy:{playersWithSaves:saveRows.length,...economy}
    });
  }catch(e){jsonError(res,e,'Impossible de charger les statistiques publiques.')}
});

const randSpawn=()=>{const a=Math.random()*Math.PI*2,r=5+Math.random()*5;return{x:Math.cos(a)*r,z:Math.sin(a)*r}};
function makeRoom(name,arena){return{name,arena,players:new Map(),host:null,wave:1,enemies:[],enemyId:1,nextWaveAt:0,tick:null}}
function spawnEnemy(r){const a=Math.random()*Math.PI*2,rad=28+Math.random()*8,boss=r.wave%5===0&&r.enemies.filter(e=>!e.dead).length===0;r.enemies.push({id:r.enemyId++,x:Math.cos(a)*rad,z:Math.sin(a)*rad,yaw:0,hp:boss?900+r.wave*80:90+r.wave*12,maxHp:boss?900+r.wave*80:90+r.wave*12,boss,dead:false,lastAttack:0})}
function state(r){return{t:'st',w:r.wave,en:r.enemies.map(e=>[e.id,e.x,e.z,e.yaw,Math.max(0,Math.round(e.hp)),e.boss?'k':'',e.boss?1:0,e.dead?1:0]),pl:[...r.players.values()].map(p=>[p.id,p.x,p.z,p.ya,p.hp,0,p.alive?1:0])}}
function saveArenaPlayer(p,r){if(p.saved||!p.uid||p.uid==='anon')return;p.saved=true;getPlayer(p.uid).then(old=>putPlayer(p.uid,{name:p.name,score:Math.max(old?.score||0,p.score),wave:Math.max(old?.wave||0,r.wave),games:(old?.games||0)+1,kills:(old?.kills||0)+p.kills,hits:(old?.hits||0)+p.hits,shots:(old?.shots||0)+p.shots})).catch(e=>console.error('Stats arène:',e.message))}
function startArenaLoop(r){if(r.tick)return;r.tick=setInterval(()=>{if(!r.players.size){clearInterval(r.tick);r.tick=null;rooms.delete(r.name);return}const now=Date.now(),alive=[...r.players.values()].filter(p=>p.alive);
 if(!r.enemies.some(e=>!e.dead)&&now>=r.nextWaveAt){if(r.enemies.length)r.wave++;r.enemies=[];for(let i=0;i<Math.min(3+r.wave,12);i++)spawnEnemy(r);r.nextWaveAt=now+2500}
 for(const e of r.enemies){if(e.dead||!alive.length)continue;const target=alive.reduce((a,b)=>Math.hypot(a.x-e.x,a.z-e.z)<Math.hypot(b.x-e.x,b.z-e.z)?a:b),dx=target.x-e.x,dz=target.z-e.z,d=Math.hypot(dx,dz)||1;e.yaw=Math.atan2(dx,dz);if(d>2.2){const step=Math.min(d-2.2,0.9*.1);e.x+=dx/d*step;e.z+=dz/d*step}else if(now-e.lastAttack>1800&&now>=target.invulnerableUntil){e.lastAttack=now;target.hp=Math.max(0,target.hp-3);if(target.hp<=0){target.alive=false;target.respawnAt=now+5000;send(target.ws,{t:'dead'})}}}
 for(const p of r.players.values()){if(!p.alive&&now>=p.respawnAt){const q=randSpawn();p.x=q.x;p.z=q.z;p.hp=100;p.alive=true;p.invulnerableUntil=now+3000;send(p.ws,{t:'resp',x:p.x,z:p.z})}}
 broadcast(r,state(r));},100)}
function dropPlayer(r,p){r.players.delete(p.id);broadcast(r,{t:'peer-',id:p.id});if(r.host===p.id){r.host=r.players.keys().next().value||null;if(r.host)broadcast(r,{t:'host',id:r.host})}if(r.arena)saveArenaPlayer(p,r);if(!r.players.size){if(r.tick)clearInterval(r.tick);rooms.delete(r.name)}}
wss.on('connection',ws=>{ws.on('message',async raw=>{let m;try{m=JSON.parse(raw.toString())}catch{return}if(!m||typeof m.t!=='string')return;
 if(m.t==='join'){
  let authUser=null;
  const accessToken=typeof m.token==='string'?m.token:'';
  if(accessToken&&accessToken.length<5000){try{const {data,error}=await supabase.auth.getUser(accessToken);if(!error&&data?.user?.email_confirmed_at)authUser=data.user}catch(e){console.warn('WebSocket auth:',e?.message)}}
  const name=String(m.room||'salon').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,40)||'salon',arena=!!m.auth,key=(arena?'arena:':'coop:')+name;let r=rooms.get(key);if(!r){r=makeRoom(key,arena);rooms.set(key,r)}if(r.players.size>=12)return send(ws,{t:'full'});const id=randomUUID().slice(0,8),q=arena?randSpawn():{x:0,z:0},p={id,uid:authUser?safeId(authUser.id):'anon',email:authUser?.email||null,ws,name:safeName(m.name),x:q.x,z:q.z,ya:0,hp:100,alive:true,respawnAt:0,score:0,kills:0,shots:0,hits:0,lastInputAt:Date.now(),lastShotAt:0,weapon:0,saved:false,invulnerableUntil:Date.now()+3000};r.players.set(id,p);ws.room=r;ws.player=p;const host=r.host||id;send(ws,{t:'welcome',id,host,x:p.x,z:p.z,identity:!!authUser,peers:[...r.players.values()].filter(x=>x.id!==id).map(x=>({id:x.id}))});if(!r.host)r.host=id;broadcast(r,{t:'peer+',id});if(arena){startArenaLoop(r);send(ws,state(r))}return}
 const r=ws.room,p=ws.player;if(!r||!p)return;
 if(m.t==='p'&&!r.arena){p.x=num(m.x,-1000,1000);p.z=num(m.z,-1000,1000);p.ya=num(m.ya,-20,20);broadcast(r,{...m,t:'p',from:p.id})}
 else if(m.t==='en'&&!r.arena&&p.id===r.host)broadcast(r,m)
 else if(m.t==='hit'&&!r.arena)broadcast(r,{...m,from:p.id})
 else if(m.t==='kill'&&!r.arena)broadcast(r,{...m,from:p.id})
 else if(m.t==='dmg'&&!r.arena){const t=[...r.players.values()].find(x=>x.id===m.to);if(t)send(t.ws,{...m,from:p.id})}
 else if(m.t==='in'&&r.arena&&p.alive){const now=Date.now(),dt=Math.max(.03,Math.min(.25,(now-p.lastInputAt)/1000));p.lastInputAt=now;const tx=num(m.x,-45,45),tz=num(m.z,-45,45),dx=tx-p.x,dz=tz-p.z,d=Math.hypot(dx,dz),maxStep=9.5*dt+.18;if(d>maxStep&&d>0){p.x+=dx/d*maxStep;p.z+=dz/d*maxStep}else{p.x=tx;p.z=tz}p.ya=num(m.ya,-Math.PI*20,Math.PI*20);p.weapon=Math.floor(num(m.w,0,2))}
 else if(m.t==='shot'&&r.arena&&p.alive){const w=Math.floor(num(m.w,0,2)),cool=[90,600,900][w];if(Date.now()-p.lastShotAt<cool)return;p.lastShotAt=Date.now();p.shots++;const dx=num(m.dx,-1,1),dz=num(m.dz,-1,1),len=Math.hypot(dx,dz)||1,ux=dx/len,uz=dz/len,range=[65,24,90][w],width=w===1?2.8:1.05;let best=null,bestAlong=range+1,bestSide=width;for(const e of r.enemies){if(e.dead)continue;const ex=e.x-p.x,ez=e.z-p.z,along=ex*ux+ez*uz,side=Math.abs(ex*uz-ez*ux);if(along>=0&&along<=range&&side<bestSide&&along<bestAlong){best=e;bestAlong=along;bestSide=side}}if(best){p.hits++;const damage=[34,15,130][w];best.hp-=damage;if(best.hp<=0){best.dead=true;p.kills++;p.score+=best.boss?500:100;send(p.ws,{t:'kill',hd:0,boss:best.boss?1:0})}}}
 else if(m.t==='finish'&&r.arena)saveArenaPlayer(p,r);
 });ws.on('close',()=>{const r=ws.room,p=ws.player;if(r&&p)dropPlayer(r,p)});});
const heartbeat=setInterval(()=>{for(const ws of wss.clients){if(ws.readyState!==WebSocket.OPEN)continue;if(ws.isAlive===false){ws.terminate();continue}ws.isAlive=false;ws.ping()}},30000);wss.on('connection',ws=>{ws.isAlive=true;ws.on('pong',()=>ws.isAlive=true)});

/* Paiements PayPal WARWORLD — livraison serveur après capture vérifiée. */
const PAYPAL_PACKS = Object.freeze({
  'starter-500': { credits: 500, cents: 99, label: 'Pack recrue — 500 crédits' },
  'soldier-1200': { credits: 1200, cents: 199, label: 'Pack soldat — 1 200 crédits' },
  'commando-3000': { credits: 3000, cents: 499, label: 'Pack commando — 3 000 crédits' },
  'elite-7000': { credits: 7000, cents: 999, label: 'Pack élite — 7 000 crédits' },
  'legend-15000': { credits: 15000, cents: 1999, label: 'Pack légende — 15 000 crédits' }
});
let paypalAccountRestrictedUntil = 0;
let paypalCachedAccessToken = '';
let paypalAccessTokenExpiresAt = 0;
const paypalConfigured = () =>
  String(process.env.PAYPAL_ENV || '').toLowerCase() === 'live' &&
  !!String(process.env.PAYPAL_CLIENT_ID || '').trim() &&
  !!String(process.env.PAYPAL_CLIENT_SECRET || '').trim() &&
  !!String(process.env.PAYPAL_WEBHOOK_ID || '').trim();
const paypalBase = () => 'https://api-m.paypal.com';
function paypalAssertAvailable() {
  if (paypalAccountRestrictedUntil > Date.now()) {
    const error = new Error('PAYPAL_PAYEE_ACCOUNT_RESTRICTED');
    error.retryAfterSeconds = Math.ceil((paypalAccountRestrictedUntil - Date.now()) / 1000);
    throw error;
  }
}
async function paypalAccessToken() {
  if (!paypalConfigured()) throw new Error('PAYPAL_NOT_CONFIGURED');
  if (paypalCachedAccessToken && paypalAccessTokenExpiresAt > Date.now() + 60000) return paypalCachedAccessToken;
  const credentials = Buffer.from(
    String(process.env.PAYPAL_CLIENT_ID).trim() + ':' + String(process.env.PAYPAL_CLIENT_SECRET).trim()
  ).toString('base64');
  const response = await fetch(paypalBase() + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + credentials, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    console.error('PayPal OAuth failed:', response.status, body.error || body.message || 'unknown', body.debug_id || '');
    throw new Error('PAYPAL_AUTH_FAILED');
  }
  paypalCachedAccessToken = body.access_token;
  paypalAccessTokenExpiresAt = Date.now() + Math.max(60, Number(body.expires_in || 300)) * 1000;
  return paypalCachedAccessToken;
}
async function paypalRequest(path, token, body, requestId = randomUUID()) {
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  if (body !== undefined) headers['PayPal-Request-Id'] = requestId;
  const response = await fetch(paypalBase() + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const safeIssues = Array.isArray(payload.details) ? payload.details.map(item => ({ issue: String(item.issue || '').slice(0,100), description: String(item.description || '').slice(0,240) })) : [];
    console.error('PayPal API failed:', response.status, payload.name || payload.message || 'unknown', JSON.stringify(safeIssues), payload.debug_id || '');
    if (safeIssues.some(item => item.issue === 'PAYEE_ACCOUNT_RESTRICTED')) {
      paypalAccountRestrictedUntil = Date.now() + 15 * 60 * 1000;
      throw new Error('PAYPAL_PAYEE_ACCOUNT_RESTRICTED');
    }
    if (response.status === 422 && safeIssues.some(item => item.issue === 'INSTRUMENT_DECLINED')) throw new Error('PAYPAL_INSTRUMENT_DECLINED');
    if (response.status === 429) throw new Error('PAYPAL_RATE_LIMITED');
    if (response.status === 401) {
      paypalCachedAccessToken = '';
      paypalAccessTokenExpiresAt = 0;
      throw new Error('PAYPAL_AUTH_FAILED');
    }
    throw new Error('PAYPAL_REQUEST_FAILED');
  }
  return payload;
}
function paypalMoneyMatches(value, currency, pack) {
  return String(currency || '').toUpperCase() === 'EUR' &&
    Math.round(Number(value) * 100) === pack.cents;
}
app.get('/api/paypal/status', (_req,res) => {
  res.setHeader('Cache-Control','no-store');
  const restricted = paypalAccountRestrictedUntil > Date.now();
  res.json({
    available: paypalConfigured() && !restricted,
    reason: restricted ? 'merchant_restricted' : (paypalConfigured() ? null : 'not_configured'),
    message: restricted
      ? 'PayPal a bloqué le compte vendeur. Les achats sont temporairement désactivés jusqu’à la levée de la restriction par PayPal.'
      : (paypalConfigured() ? '' : 'Le paiement PayPal n’est pas encore configuré.'),
    currency: 'EUR'
  });
});
app.post('/api/paypal/create-order', rateLimit({ windowMs: 60000, max: 8 }), async (req, res) => {
  let internalOrderId = null;
  try {
    res.setHeader('Cache-Control', 'no-store');
    const user = await authenticatedUser(req, res);
    if (!user) return;
    if (!paypalConfigured()) return res.status(503).json({ error: 'Le paiement PayPal réel n’est pas encore configuré par le responsable du compte.' });
    paypalAssertAvailable();
    const packId = String(req.body?.packId || '');
    const pack = PAYPAL_PACKS[packId];
    if (!pack) return res.status(400).json({ error: 'Pack de crédits invalide.' });
    const internalId = randomUUID();
    internalOrderId = internalId;
    const { error: insertError } = await supabase.from('ww_paypal_orders').insert({
      id: internalId, user_id: user.id, pack_id: packId,
      credits: pack.credits, amount_cents: pack.cents, currency: 'EUR', status: 'pending'
    });
    if (insertError) throw insertError;
    const token = await paypalAccessToken();
    const hubUrl = String(process.env.PAYPAL_RETURN_URL || 'https://dust-siege-hub.onrender.com/').trim();
    const order = await paypalRequest('/v2/checkout/orders', token, {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: internalId,
        custom_id: internalId,
        invoice_id: 'WW-' + internalId,
        description: pack.label,
        amount: { currency_code: 'EUR', value: (pack.cents / 100).toFixed(2) }
      }],
      application_context: {
        brand_name: 'WARWORLD',
        user_action: 'PAY_NOW',
        return_url: hubUrl + (hubUrl.includes('?') ? '&' : '?') + 'paypal=return',
        cancel_url: hubUrl + (hubUrl.includes('?') ? '&' : '?') + 'paypal=cancel'
      }
    });
    if (!order.id || !Array.isArray(order.links)) throw new Error('PAYPAL_ORDER_INVALID');
    const approval = order.links.find(link => link.rel === 'approve' || link.rel === 'payer-action');
    if (!approval?.href) throw new Error('PAYPAL_APPROVAL_LINK_MISSING');
    const { error: updateError } = await supabase.from('ww_paypal_orders')
      .update({ paypal_order_id: order.id, status: 'created' }).eq('id', internalId).eq('user_id', user.id);
    if (updateError) throw updateError;
    res.json({ ok: true, orderId: order.id, approvalUrl: approval.href });
  } catch (e) {
    if (internalOrderId) await supabase.from('ww_paypal_orders').update({ status: 'failed' }).eq('id', internalOrderId);
    if (e?.message === 'PAYPAL_NOT_CONFIGURED') return res.status(503).json({ error: 'Le paiement PayPal réel n’est pas encore configuré.' });
    if (e?.message === 'PAYPAL_PAYEE_ACCOUNT_RESTRICTED') return res.status(503).json({ error: 'PayPal bloque le compte vendeur (compte marchand restreint). Aucun paiement n’a été créé. Le titulaire du compte doit résoudre la restriction auprès de PayPal.' });
    if (e?.message === 'PAYPAL_AUTH_FAILED') return res.status(503).json({ error: 'PayPal refuse l’authentification de la boutique. Les identifiants API configurés sur le serveur doivent être vérifiés.' });
    if (e?.message === 'PAYPAL_REQUEST_FAILED') return res.status(502).json({ error: 'PayPal a refusé la préparation du paiement. Aucun crédit n’a été ajouté. Réessaie plus tard.' });
    if (e?.message === 'PAYPAL_INSTRUMENT_DECLINED') return res.status(409).json({ error: 'Le moyen de paiement a été refusé par PayPal. Choisis-en un autre.' });
    if (e?.message === 'PAYPAL_RATE_LIMITED') return res.status(429).json({ error: 'PayPal reçoit trop de demandes. Attends un instant puis réessaie.' });
    jsonError(res, e, 'Impossible de préparer le paiement PayPal.');
  }
});
app.post('/api/paypal/capture-order', rateLimit({ windowMs: 60000, max: 12 }), async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const user = await authenticatedUser(req, res);
    if (!user) return;
    if (!paypalConfigured()) return res.status(503).json({ error: 'Le paiement PayPal n’est pas configuré.' });
    const orderId = String(req.body?.orderId || '').trim();
    if (!/^[A-Z0-9-]{8,80}$/i.test(orderId)) return res.status(400).json({ error: 'Commande PayPal invalide.' });
    const { data: row, error: lookupError } = await supabase.from('ww_paypal_orders')
      .select('*').eq('paypal_order_id', orderId).eq('user_id', user.id).maybeSingle();
    if (lookupError) throw lookupError;
    if (!row) return res.status(404).json({ error: 'Commande introuvable pour ce compte WARWORLD.' });
    if (row.status === 'paid') return res.json({ ok: true, delivered: true, alreadyDelivered: true, credits: row.credits });
    const pack = PAYPAL_PACKS[row.pack_id];
    if (!pack || row.credits !== pack.credits || row.amount_cents !== pack.cents || row.currency !== 'EUR')
      return res.status(409).json({ error: 'Les informations de cette commande ne correspondent pas au catalogue.' });
    const token = await paypalAccessToken();
    const capture = await paypalRequest('/v2/checkout/orders/' + encodeURIComponent(orderId) + '/capture', token, {});
    const purchase = capture.purchase_units?.[0];
    const captureData = purchase?.payments?.captures?.[0];
    if (capture.status !== 'COMPLETED' || captureData?.status !== 'COMPLETED' ||
        purchase?.custom_id !== row.id ||
        !paypalMoneyMatches(captureData?.amount?.value, captureData?.amount?.currency_code, pack)) {
      return res.status(409).json({ error: 'PayPal n’a pas confirmé le montant attendu. Aucun crédit n’a été ajouté.' });
    }
    const { data: delivery, error: deliveryError } = await supabase.rpc('ww_paypal_fulfill_order', {
      p_internal_order_id: row.id, p_capture_id: captureData.id
    });
    if (deliveryError) throw deliveryError;
    if (!delivery?.ok) return res.status(409).json({ error: 'Paiement reçu, mais livraison à vérifier. Contacte le support avec ta commande.' });
    res.json({ ok: true, delivered: true, alreadyDelivered: !!delivery.alreadyDelivered,
      credits: Number(delivery.credits || row.credits), balance: delivery.balance ?? null });
  } catch (e) {
    if (e?.message === 'PAYPAL_NOT_CONFIGURED') return res.status(503).json({ error: 'Le paiement PayPal n’est pas configuré.' });
    if (e?.message === 'PAYPAL_PAYEE_ACCOUNT_RESTRICTED') return res.status(503).json({ error: 'Le compte vendeur PayPal est restreint. Aucun crédit ne sera ajouté tant que PayPal n’aura pas levé le blocage.' });
    if (e?.message === 'PAYPAL_INSTRUMENT_DECLINED') return res.status(409).json({ error: 'PayPal a refusé le moyen de paiement. Choisis-en un autre.' });
    if (e?.message === 'PAYPAL_RATE_LIMITED') return res.status(429).json({ error: 'PayPal reçoit trop de demandes. Attends un instant puis réessaie.' });
    jsonError(res, e, 'Impossible de confirmer et livrer les crédits.');
  }
});

/* Achat direct des 100 mods premium par PayPal — prix et catalogue contrôlés côté serveur. */
function paypalModMoneyMatches(value, currency, mod) {
  return String(currency || '').toUpperCase() === 'EUR' &&
    Math.round(Number(value) * 100) === mod.cents;
}
app.get('/api/mods/purchases', async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await authenticatedUser(req,res); if(!user) return;
    const {data,error} = await supabase.from('ww_mod_purchases')
      .select('mod_id,mod_name,price_cents,created_at')
      .eq('user_id',user.id).order('created_at',{ascending:false}).limit(150);
    if(error) throw error;
    res.json({items:(data||[]).map(row=>({id:row.mod_id,name:row.mod_name,priceCents:row.price_cents,createdAt:row.created_at}))});
  } catch(e) { jsonError(res,e,'Impossible de charger les mods achetés.'); }
});

/* Activation des codes DUST remis manuellement après vérification d'un achat. */
app.post('/api/mods/redeem-code', rateLimit({windowMs:60000,max:8}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res); if(!user) return;
    const code=String(req.body?.code||'').toUpperCase().replace(/\\s+/g,'').trim();
    if(!/^DUST-[A-Z0-9]{6,12}$/.test(code))
      return res.status(400).json({error:'Code invalide. Vérifie le format DUST-XXXXXX.'});
    const codeHash=createHash('sha256').update(code,'utf8').digest('hex');
    const {data:result,error}=await supabase.rpc('ww_mod_redeem_code',{
      p_user_id:user.id,p_code_hash:codeHash
    });
    if(error) throw error;
    if(!result?.ok){
      const messages={
        INVALID_CODE:'Code invalide.',
        CODE_ALREADY_USED:'Ce code a déjà été utilisé.',
        ALREADY_OWNED:'Tu possèdes déjà ce mod.'
      };
      return res.status(409).json({error:messages[result?.error]||'Ce code ne peut pas être utilisé.'});
    }
    res.json({ok:true,modId:result.modId,name:result.name});
  } catch(e) { jsonError(res,e,'Impossible de valider ce code.'); }
});

app.post('/api/paypal/create-mod-order', rateLimit({windowMs:60000,max:8}), async (req,res) => {
  let internalOrderId = null;
  try {
    res.setHeader('Cache-Control','no-store');
    const user = await authenticatedUser(req,res); if(!user) return;
    if(!paypalConfigured()) return res.status(503).json({error:'Le paiement PayPal réel doit être configuré et validé par le responsable adulte du compte.'});
    paypalAssertAvailable();
    const modId = String(req.body?.modId||'').trim();
    const mod = WW_MOD_PAYPAL_CATALOG[modId];
    if(!mod) return res.status(400).json({error:'Mod premium inconnu.'});
    const {data:owned,error:ownedError} = await supabase.from('ww_mod_purchases')
      .select('mod_id').eq('user_id',user.id).eq('mod_id',modId).maybeSingle();
    if(ownedError) throw ownedError;
    if(owned) return res.status(409).json({error:'Tu possèdes déjà ce mod.'});
    const internalId = randomUUID();
    internalOrderId = internalId;
    const {error:insertError} = await supabase.from('ww_mod_paypal_orders').insert({
      id:internalId,user_id:user.id,mod_id:modId,mod_name:mod.name,
      amount_cents:mod.cents,currency:'EUR',status:'pending'
    });
    if(insertError) throw insertError;
    const token = await paypalAccessToken();
    const hubUrl = String(process.env.PAYPAL_RETURN_URL || 'https://dust-siege-hub.onrender.com/').trim();
    const order = await paypalRequest('/v2/checkout/orders',token,{
      intent:'CAPTURE',
      purchase_units:[{
        reference_id:internalId,custom_id:internalId,invoice_id:'WWMOD-'+internalId,
        description:'Mod WARWORLD : '+mod.name,
        amount:{currency_code:'EUR',value:(mod.cents/100).toFixed(2)}
      }],
      application_context:{
        brand_name:'WARWORLD',user_action:'PAY_NOW',
        return_url:hubUrl+(hubUrl.includes('?')?'&':'?')+'paypal=mod-return',
        cancel_url:hubUrl+(hubUrl.includes('?')?'&':'?')+'paypal=mod-cancel'
      }
    });
    if(!order.id||!Array.isArray(order.links)) throw new Error('PAYPAL_ORDER_INVALID');
    const approval=order.links.find(link=>link.rel==='approve'||link.rel==='payer-action');
    if(!approval?.href) throw new Error('PAYPAL_APPROVAL_LINK_MISSING');
    const {error:updateError}=await supabase.from('ww_mod_paypal_orders')
      .update({paypal_order_id:order.id,status:'created'}).eq('id',internalId).eq('user_id',user.id);
    if(updateError) throw updateError;
    res.json({ok:true,orderId:order.id,approvalUrl:approval.href,modId,name:mod.name,amountCents:mod.cents});
  } catch(e) {
    if(internalOrderId) await supabase.from('ww_mod_paypal_orders').update({status:'failed'}).eq('id',internalOrderId);
    if(e?.message==='PAYPAL_NOT_CONFIGURED') return res.status(503).json({error:'Le paiement PayPal n’est pas configuré.'});
    if(e?.message==='PAYPAL_PAYEE_ACCOUNT_RESTRICTED') return res.status(503).json({error:'PayPal bloque le compte vendeur (compte marchand restreint). Aucun paiement n’a été créé. Le titulaire du compte doit résoudre la restriction auprès de PayPal.'});
    if(e?.message==='PAYPAL_AUTH_FAILED') return res.status(503).json({error:'PayPal refuse l’authentification de la boutique. Les identifiants API configurés sur le serveur doivent être vérifiés.'});
    if(e?.message==='PAYPAL_REQUEST_FAILED') return res.status(502).json({error:'PayPal a refusé la préparation du paiement. Aucun mod n’a été débloqué. Réessaie plus tard.'});
    if(e?.message==='PAYPAL_INSTRUMENT_DECLINED') return res.status(409).json({error:'Le moyen de paiement a été refusé par PayPal. Choisis-en un autre.'});
    if(e?.message==='PAYPAL_RATE_LIMITED') return res.status(429).json({error:'PayPal reçoit trop de demandes. Attends un instant puis réessaie.'});
    jsonError(res,e,'Impossible de préparer le paiement PayPal du mod.');
  }
});
app.post('/api/paypal/capture-mod-order', rateLimit({windowMs:60000,max:12}), async (req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const user=await authenticatedUser(req,res); if(!user) return;
    if(!paypalConfigured()) return res.status(503).json({error:'Le paiement PayPal n’est pas configuré.'});
    const orderId=String(req.body?.orderId||'').trim();
    if(!/^[A-Z0-9-]{8,80}$/i.test(orderId)) return res.status(400).json({error:'Commande PayPal invalide.'});
    const {data:row,error:lookupError}=await supabase.from('ww_mod_paypal_orders')
      .select('*').eq('paypal_order_id',orderId).eq('user_id',user.id).maybeSingle();
    if(lookupError) throw lookupError;
    if(!row) return res.status(404).json({error:'Commande PayPal introuvable pour ce compte WARWORLD.'});
    if(row.status==='paid') return res.json({ok:true,delivered:true,alreadyDelivered:true,modId:row.mod_id,name:row.mod_name});
    const mod=WW_MOD_PAYPAL_CATALOG[row.mod_id];
    if(!mod||row.amount_cents!==mod.cents||row.currency!=='EUR')
      return res.status(409).json({error:'Le prix de cette commande ne correspond pas au catalogue officiel.'});
    const token=await paypalAccessToken();
    const capture=await paypalRequest('/v2/checkout/orders/'+encodeURIComponent(orderId)+'/capture',token,{});
    const purchase=capture.purchase_units?.[0],captureData=purchase?.payments?.captures?.[0];
    if(capture.status!=='COMPLETED'||captureData?.status!=='COMPLETED'||
       purchase?.custom_id!==row.id||
       !paypalModMoneyMatches(captureData?.amount?.value,captureData?.amount?.currency_code,mod))
      return res.status(409).json({error:'PayPal n’a pas confirmé le montant attendu. Le mod n’a pas été débloqué.'});
    const {data:delivery,error:deliveryError}=await supabase.rpc('ww_paypal_fulfill_mod_order',{
      p_internal_order_id:row.id,p_capture_id:String(captureData.id||'')
    });
    if(deliveryError) throw deliveryError;
    if(!delivery?.ok) return res.status(409).json({error:'Paiement reçu, mais déblocage à vérifier. Contacte le support WARWORLD.'});
    res.json({ok:true,delivered:true,alreadyDelivered:!!delivery.alreadyDelivered,modId:row.mod_id,name:row.mod_name});
  } catch(e) {
    if(e?.message==='PAYPAL_NOT_CONFIGURED') return res.status(503).json({error:'Le paiement PayPal n’est pas configuré.'});
    if(e?.message==='PAYPAL_PAYEE_ACCOUNT_RESTRICTED') return res.status(503).json({error:'Le compte vendeur PayPal est restreint. Aucun mod ne sera débloqué tant que PayPal n’aura pas levé le blocage.'});
    if(e?.message==='PAYPAL_INSTRUMENT_DECLINED') return res.status(409).json({error:'PayPal a refusé le moyen de paiement. Choisis-en un autre.'});
    if(e?.message==='PAYPAL_RATE_LIMITED') return res.status(429).json({error:'PayPal reçoit trop de demandes. Attends un instant puis réessaie.'});
    jsonError(res,e,'Impossible de confirmer et débloquer le mod.');
  }
});

app.post('/api/paypal/webhook', rateLimit({ windowMs: 60000, max: 60 }), async (req, res) => {
  try {
    if (!paypalConfigured()) return res.sendStatus(503);
    const token = await paypalAccessToken();
    const h = req.headers;
    const verification = await paypalRequest('/v1/notifications/verify-webhook-signature', token, {
      auth_algo: h['paypal-auth-algo'],
      cert_url: h['paypal-cert-url'],
      transmission_id: h['paypal-transmission-id'],
      transmission_sig: h['paypal-transmission-sig'],
      transmission_time: h['paypal-transmission-time'],
      webhook_id: String(process.env.PAYPAL_WEBHOOK_ID).trim(),
      webhook_event: req.body
    });
    if (verification.verification_status !== 'SUCCESS') return res.sendStatus(400);
    if (req.body?.event_type !== 'PAYMENT.CAPTURE.COMPLETED') return res.json({ received: true });
    const resource = req.body.resource || {};
    const internalId = String(resource.custom_id || resource.supplementary_data?.related_ids?.order_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(internalId)) return res.json({ received: true, ignored: true });
    const { data: row, error } = await supabase.from('ww_paypal_orders').select('*').eq('id', internalId).maybeSingle();
    if (error) throw error;
    if (!row) {
      const {data:modOrder,error:modLookupError}=await supabase.from('ww_mod_paypal_orders')
        .select('*').eq('id',internalId).maybeSingle();
      if(modLookupError) throw modLookupError;
      if(!modOrder) return res.json({received:true,ignored:true});
      const mod=WW_MOD_PAYPAL_CATALOG[modOrder.mod_id];
      if(!mod||modOrder.amount_cents!==mod.cents||modOrder.currency!=='EUR'||
         resource.status!=='COMPLETED'||
         !paypalModMoneyMatches(resource.amount?.value,resource.amount?.currency_code,mod)) return res.sendStatus(400);
      const {data:delivery,error:deliveryError}=await supabase.rpc('ww_paypal_fulfill_mod_order',{
        p_internal_order_id:modOrder.id,p_capture_id:String(resource.id||'')
      });
      if(deliveryError) throw deliveryError;
      if(!delivery?.ok) return res.status(409).json({received:true,delivered:false});
      return res.json({received:true,delivered:true,modId:modOrder.mod_id});
    }
    const pack = PAYPAL_PACKS[row.pack_id];
    if (!pack || resource.status !== 'COMPLETED' ||
        !paypalMoneyMatches(resource.amount?.value, resource.amount?.currency_code, pack)) return res.sendStatus(400);
    const { data: delivery, error: deliveryError } = await supabase.rpc('ww_paypal_fulfill_order', {
      p_internal_order_id: row.id, p_capture_id: String(resource.id || '')
    });
    if (deliveryError) throw deliveryError;
    if (!delivery?.ok) return res.status(409).json({ received: true, delivered: false });
    res.json({ received: true, delivered: true });
  } catch (e) {
    jsonError(res, e, 'Erreur de traitement du webhook PayPal.');
  }
});

app.get('/health',(_req,res)=>res.json({ok:true,websocket:true,arenaAuthority:true,renderPostgres:renderPostgresReady()}));
const PORT=process.env.PORT||3000;server.listen(PORT,()=>console.log(`Dust Siege API + WebSocket en écoute sur ${PORT}`));
initRenderPostgres().catch(e=>console.error('Initialisation Render PostgreSQL impossible :',e?.message||e));

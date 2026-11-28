import { DEVICE, APP, UA_NATIVE, ENTRANCE_HEADERS_BASE, KASPI_ENTRANCE_URL, KASPI_MTOKEN_URL } from './config.js';
import { createEmptySession, applyOrgContext, cashierBinding } from './session.js';
import { generateECDH, completeECDH, computeTokenSnMac, signDataPayload, computeXSU, computeXSign } from './crypto.js';
import { loggedFetch, extractUserToken, entranceCookie, generateUUID, nowISO, normalizePhone } from './helpers.js';

const loginLifetime = 5 * 60_000;

export async function loginCashier(phone, readOtp, { request = loggedFetch, now = Date.now, claimLogin } = {}) {
  const phoneNumber = normalizePhone(phone);
  if (phoneNumber.length !== 10) throw new Error('invalid_phone');
  if (claimLogin && !claimLogin()) throw new Error('login_rate_limited');
  const validUntil = now() + loginLifetime;
  const session = createEmptySession();
  const read = async (response, phase) => {
    if (now() >= validUntil) throw new Error('login_expired');
    if (!response.ok) throw new Error('login_' + phase + '_http_error');
    session.userToken = extractUserToken(response) ?? session.userToken;
    const body = await response.json().catch(() => null);
    if (now() >= validUntil) throw new Error('login_expired');
    if (!body || typeof body !== 'object') throw new Error('login_' + phase + '_invalid_response');
    return body;
  };
  const init = await request(`${KASPI_ENTRANCE_URL}/api/v1/entrance/step`, {
    method: 'POST',
    headers: {
      ...ENTRANCE_HEADERS_BASE,
      Referer: `${KASPI_ENTRANCE_URL}/process/entrance/?auth=2&appBuild=${APP.build}&appVersion=${APP.version}&platformVersion=${APP.platformVer}&platformType=IOS&deviceBrand=${APP.brand}&deviceModel=${APP.model}&deviceId=${DEVICE.deviceId}&installId=${DEVICE.installId}&frontCameraAvailable=true&sf=registration&pc=KPEntrance&noPass=0`,
      Cookie: entranceCookie(),
    },
    body: JSON.stringify({
      data: {},
      Data: {
        auth: '2',
        appBuild: APP.build,
        appVersion: APP.version,
        platformVersion: APP.platformVer,
        platformType: 'IOS',
        deviceBrand: APP.brand,
        deviceModel: APP.model,
        deviceId: DEVICE.deviceId,
        installId: DEVICE.installId,
        frontCameraAvailable: 'true',
        sf: 'registration',
        pc: 'KPEntrance',
        noPass: '0',
      },
      actType: 'Success',
    }),
  });

  const first = await read(init, 'init');
  session.processId = first.meta?.pId;
  if (!session.processId) throw new Error('login_init_rejected');

  const sms = await request(`${KASPI_ENTRANCE_URL}/api/v1/entrance/step`, {
    method: 'POST',
    headers: {
      ...ENTRANCE_HEADERS_BASE,
      Referer: `${KASPI_ENTRANCE_URL}/process/universal-enter-phone-number?pId=${session.processId}&firstPage=KPUniversalEnterPhoneNumber`,
      Cookie: entranceCookie(session.userToken),
    },
    body: JSON.stringify({
      meta: { pId: session.processId, sn: 'EnterPhoneNumber' },
      data: { phoneNumber },
      actType: 'Success',
    }),
  });

  const second = await read(sms, 'sms');
  if (second.view?.code !== 'EnterOtp') throw new Error('login_sms_rejected');
  for (let attempt = 0; attempt < 3; attempt++) {
    const otp = await readOtp(Math.max(0, validUntil - now()));
    if (now() >= validUntil) throw new Error('login_expired');
    if (!/^\d{4,8}$/.test(otp)) continue;
    const verify = await request(`${KASPI_ENTRANCE_URL}/api/v1/entrance/step`, {
      method: 'POST',
      headers: {
        ...ENTRANCE_HEADERS_BASE,
        Referer: `${KASPI_ENTRANCE_URL}/process/universal-enter-phone-number?pId=${session.processId}&firstPage=KPUniversalEnterPhoneNumber`,
        Cookie: entranceCookie(session.userToken),
      },
      body: JSON.stringify({
        meta: { pId: session.processId, sn: 'ViewEnterOtp' },
        data: { userOtp: otp, inputType: 'auto' },
        actType: 'Success',
      }),
    });

    const third = await read(verify, 'otp');
    if (third.data?.type === 'kpDeviceRegistration' || third.view?.code === 'KPMobileCall') {
      return doFinish(session, request, read);
    }
  }
  throw new Error('login_otp_rejected');
}

async function doFinish(session, request, read) {
  const ecdhX509 = generateECDH();

  const signedDataObj = {
    installId: DEVICE.installId,
    time: nowISO(),
    auth: [{ value: '', type: 'pincode' }],
    userIdHash: '',
  };
  const signedDataB64 = Buffer.from(JSON.stringify(signedDataObj)).toString('base64');

  const finishUrl = `${KASPI_ENTRANCE_URL}/api/v1/kpentrance/finish`;
  const finishHeaders = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'Accept-Language': 'ru',
    'Accept-Encoding': 'gzip, deflate, br',
    'User-Agent': UA_NATIVE,
    'X-Time': nowISO(),
    'X-Call': 'notConnected',
    'X-Platform-Type': APP.platform,
    'X-PkTag': DEVICE.pkTag,
    'X-SU': computeXSU(finishUrl),
    'X-Net-Type': 'WIFI/ETHERNET',
    'X-Emulator': '0',
    'X-Locale': APP.locale,
    'X-SV': '2',
    'X-Request-ID': generateUUID(),
    'X-Time-Zone': 'GMT+05:00',
    'X-SH': 'url,X-Time-Zone,X-Request-ID,X-Net-Type,X-Emulator,X-Call,X-Platform-Type,X-Locale,X-Time,X-SV',
  };
  const finishBody = JSON.stringify({
    signed: { sign: signDataPayload(signedDataB64), data: signedDataB64 },
    guard: { pinHash: DEVICE.pinHash, x509: ecdhX509 },
    processId: session.processId,
  });
  finishHeaders['X-Sign'] = computeXSign(finishUrl, finishHeaders, finishHeaders['X-SH'], finishBody);

  const resp = await request(finishUrl, {
    method: 'POST',
    headers: finishHeaders,
    body: finishBody,
  });

  const body = await read(resp, 'finish');

  if (body.success && body.data?.tokenSN) {
    session.tokenSN = body.data.tokenSN;

    let rawSecret;
    try {
      rawSecret = completeECDH(body.data.x509);
    } catch {
      throw new Error('login_key_exchange_invalid');
    }

    // Fetch org context
    const orgUrl = `${KASPI_MTOKEN_URL}/v08/organizations/org-context-otp`;
    const orgHeaders = {
      'Content-Type': 'application/json',
      Accept: '*/*',
      'Accept-Language': 'ru',
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': UA_NATIVE,
      'X-Kb-TokenSn': session.tokenSN,
      'X-Kb-TokenSnMac': computeTokenSnMac(session.tokenSN, rawSecret),
      'X-Install-ID': DEVICE.installId,
      'X-App-Ver': APP.version,
      'X-App-Bld': APP.build,
      'X-Locale': APP.locale,
      'X-Call': 'notConnected',
      'X-Time': nowISO(),
      'X-S': 'R:0|E:0|RH:0|N:0',
      'X-SV': '2',
      'X-Kb-Client-Ip': '192.168.1.96',
      'X-PkTag': DEVICE.pkTag,
      'X-SU': computeXSU(orgUrl),
      'X-SH':
        'url,X-Kb-Client-Ip,X-Time,X-App-Ver,X-SV,X-Locale,X-App-Bld,X-Install-ID,X-Kb-TokenSn,X-S,X-Kb-TokenSnMac,X-Call',
      'X-Request-ID': generateUUID(),
    };
    const orgPayload = JSON.stringify({
      DeviceInformation: {
        SdkVersion: 'AOTP service',
        DeviceId: DEVICE.deviceId,
        ApplicationId: 'kz.kaspi.business',
        ScreenWidth: APP.screenW,
        Model: APP.model,
        ScreenHeight: APP.screenH,
        DeviceName: APP.deviceName,
        VersionName: APP.version,
        BuildRelease: `${APP.platform} ${APP.platformVer}`,
        Brand: APP.brand,
        Board: APP.platformVer,
        Platform: APP.platform,
        Product: 'Kaspi Pay',
        frontCameraAvailable: true,
        VersionCode: APP.build,
        InstallId: DEVICE.installId,
      },
      OrganizationId: 0,
    });
    orgHeaders['X-Sign'] = computeXSign(orgUrl, orgHeaders, orgHeaders['X-SH'], orgPayload);

    const orgResp = await request(orgUrl, {
      method: 'POST',
      headers: orgHeaders,
      body: orgPayload,
    });

    const orgBody = await read(orgResp, 'organization');
    if ((orgBody.StatusCode != null && orgBody.StatusCode !== 0) ||
        !orgBody.Data?.Current || typeof orgBody.Data.Current !== 'object') {
      throw new Error('login_organization_unavailable');
    }
    applyOrgContext(session, orgBody.Data);
    cashierBinding(session);

    return { tokenSN: session.tokenSN, secret: rawSecret.toString('base64'), orgName: session.orgName,
      profileId: session.profileId, organizationId: session.organizationId,
      empId: session.empId, isCashier: session.isCashier };
  }
  throw new Error('login_finish_rejected');
}

const SESSION_FIELDS = [
  'processId',
  'userToken',
  'tokenSN',
  'tokenSnMac',
  'qrPayTokenSnMac',
  'profileId',
  'phoneNumber',
  'orgName',
  'userId',
  'organizationId',
  'organizationIdn',
  'organizationKbe',
  'empId',
  'accessLevelType',
  'isCashier',
  'payerType',
  'categoryName',
  'possiblePaymentMethods',
  'showFakeCard',
];

export const createEmptySession = () => Object.fromEntries(SESSION_FIELDS.map((k) => [k, null]));

export const sessionFields = () => [...SESSION_FIELDS];

export function cashierId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^(?!0+$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) ? value : null;
}

export function cashierBinding(session) {
  const profile = cashierId(session.profileId);
  const organization = cashierId(session.organizationId);
  if (!profile) throw new Error('cashier_profile_missing');
  if (!organization) throw new Error('cashier_organization_missing');
  if (session.isCashier !== true) throw new Error('cashier_role_required');
  const employee = cashierId(session.empId);
  if (session.empId && session.empId !== '0' && !employee) throw new Error('cashier_employee_id_invalid');
  return {
    KASPI_PROFILE_ID: profile,
    KASPI_ORGANIZATION_ID: organization,
    KASPI_EMPLOYEE_ID: employee ?? ''
  };
}

export const applyOrgContext = (session, data) => {
  const cur = data.Current || {};
  session.profileId = cur.ProfileId || session.profileId;
  session.orgName = cur.OrganizationName || session.orgName;
  session.organizationId = cur.OrganizationId || session.organizationId;
  session.organizationIdn = cur.OrganizationIdn || session.organizationIdn;
  session.organizationKbe = cur.OrganizationKbe || session.organizationKbe;
  session.empId = cur.EmpId || session.empId;
  session.accessLevelType = cur.AccessLevelType ?? session.accessLevelType;
  session.isCashier = cur.IsCashier ?? session.isCashier;
  session.payerType = cur.PayerType || session.payerType;
  session.categoryName = cur.CategoryName || session.categoryName;
  session.possiblePaymentMethods = cur.PossiblePaymentMethods || session.possiblePaymentMethods;
  session.showFakeCard = cur.ShowFakeCard ?? session.showFakeCard;
  session.userId = data.UserId || session.userId;
  session.phoneNumber = data.PhoneNumber || session.phoneNumber;
};

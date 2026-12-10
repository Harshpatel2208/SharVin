import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { chatSocketService } from '../modules/chat/chatSocketService';
import { networkFetch, OfflineNetworkError } from '../offline/networkFetch';
import { clearTenantOfflineData } from '../offline/sharvinDb';

export type UserRole = 'retailer' | 'wholesaler' | 'driver';
export type BusinessTier = 'factory' | 'distributor' | 'wholesaler' | 'retailer';
export type RetailerSubRole = 'owner' | 'cashier' | 'retailer_manager';
export type WholesalerSubRole = 'owner' | 'wholesaler_manager' | 'godown_manager' | 'field_agent';

export interface AuthenticatedUser {
  id: string;
  principalId: string;
  hasStaffAccounts?: boolean;
  principalKind: 'owner' | 'retailer_staff' | 'wholesaler_staff';
  fullName: string;
  userType: UserRole;
  roleName: string;
  permissions: string[];
  businessName: string | null;
  phoneNumber?: string | null;
  email?: string | null;
  businessTier?: BusinessTier | null;
  canBuy?: boolean;
  canSell?: boolean;
  whatsappNumber?: string | null;
  preferredLanguage?: string;
  schemesEnabled?: boolean;
  profile?: {
    schemesEnabled?: boolean;
    gstNumber?: string | null;
    businessCategory?: string | null;
    storeSize?: string | null;
  } | null;
}

export interface SignUpInput {
  fullName: string;
  businessName: string;
  userType?: 'retailer' | 'wholesaler';
  businessTier?: BusinessTier;
  email?: string;
  gstNumber?: string;
  password: string;
  phoneNumber: string;
}

type SignupResult = { status: 'ACTIVE' } | { status: 'PENDING_VERIFICATION'; email: string };

export interface BusinessProfile {
  userId: string;
  role: UserRole;
  businessName: string;
  ownerName: string;
  phoneNumber: string;
  email: string;
  gstNumber: string;
  category: string;
  address: string;
}

interface RoleContextType {
  ready: boolean;
  isOfflineSession: boolean;
  user: AuthenticatedUser | null;
  isAuthenticated: boolean;
  role: UserRole;
  profile: BusinessProfile;
  permissions: string[];
  hasPermission: (permission: string) => boolean;
  login: (identifier: string, password: string) => Promise<void>;
  /** Adopts the user returned after the server issues the HttpOnly session cookie. */
  setSession: (user: AuthenticatedUser) => void;
  signup: (input: SignUpInput) => Promise<SignupResult>;
  verifyEmail: (email: string, otp: string) => Promise<void>;
  resendVerificationOtp: (email: string) => Promise<void>;
  logout: () => Promise<void>;
  setRole: (role: UserRole) => void;
  toggleRole: () => void;
  retailerSubRole: RetailerSubRole;
  setRetailerSubRole: (subRole: RetailerSubRole) => void;
  wholesalerSubRole: WholesalerSubRole;
  setWholesalerSubRole: (subRole: WholesalerSubRole) => void;
  isPinUnlocked: boolean;
  requiresCounterSecurity: boolean;
  pinModalOpen: boolean;
  setPinModalOpen: (open: boolean) => void;
  pendingProtectedAction: string | null;
  promptOwnerPin: (actionName?: string) => void;
  verifyPin: (pin: string) => Promise<boolean>;
  lockPin: () => void;
}

const RoleContext = createContext<RoleContextType | undefined>(undefined);
const responseError = (body: any, fallback: string): string =>
  typeof body?.error === 'string' ? body.error : body?.error?.message || body?.message || fallback;

const offlineSessionKey = 'sharvin_offline_pos_session';
const offlineSessionDuration = 24 * 60 * 60 * 1000;

function readOfflineSession() {
  try {
    const value = JSON.parse(sessionStorage.getItem(offlineSessionKey) ?? 'null') as { user: AuthenticatedUser; savedAt: number } | null;
    return value?.user?.id && value.user.userType === 'retailer' && Date.now() - value.savedAt < offlineSessionDuration
      ? value.user : null;
  } catch { return null; }
}

function rememberOfflineSession(user: AuthenticatedUser | null) {
  try {
    const previous = readOfflineSession();
    if (previous && previous.id !== user?.id) void clearTenantOfflineData(previous.id).catch(() => {});
    if (!user || user.userType !== 'retailer' || !user.permissions.some((permission) => permission === '*' || permission === 'pos.sell')) {
      sessionStorage.removeItem(offlineSessionKey);
      return;
    }
    const { id, principalId, principalKind, fullName, userType, roleName, businessName, profile, preferredLanguage } = user;
    sessionStorage.setItem(offlineSessionKey, JSON.stringify({ savedAt: Date.now(), user: {
      id, principalId, principalKind, fullName, userType, roleName, businessName, preferredLanguage,
      permissions: ['pos.read', 'pos.sell'], profile: { gstNumber: profile?.gstNumber },
    } }));
  } catch { /* Session storage is optional for online operation. */ }
}

export const RoleProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [isOfflineSession, setIsOfflineSession] = useState(false);
  const [ready, setReady] = useState(false);
  const [pinUnlockedUntil, setPinUnlockedUntil] = useState(0);
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [pendingProtectedAction, setPendingProtectedAction] = useState<string | null>(null);
  const sessionGeneration = useRef(0);

  useEffect(() => {
    // Remove JWTs issued by older builds; authentication now relies exclusively on the HttpOnly cookie.
    sessionStorage.removeItem('sharvin_token');
    let mounted = true;
    const load = async () => {
      const generation = ++sessionGeneration.current;
      const stillCurrent = () => mounted && generation === sessionGeneration.current;
      try {
        const res = await networkFetch('/api/v1/auth/me', { credentials: 'include' });
        if (!res.ok) throw new Error('Session expired');
        const body = await res.json();
        if (!body.success) throw new Error('Session expired');
        if (stillCurrent()) {
          const current = body.data as AuthenticatedUser;
          rememberOfflineSession(current);
          setUser(current);
          setIsOfflineSession(false);
        }
      } catch (error) {
        if (!stillCurrent()) return;
        const cached = error instanceof OfflineNetworkError ? readOfflineSession() : null;
        if (!(error instanceof OfflineNetworkError)) rememberOfflineSession(null);
        setUser(cached);
        setIsOfflineSession(Boolean(cached));
      } finally { if (stillCurrent()) setReady(true); }
    };
    void load();
    window.addEventListener('online', load);
    return () => { mounted = false; window.removeEventListener('online', load); };
  }, []);

  const login = async (identifier: string, password: string) => {
    const res = await fetch('/api/v1/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    const body = await res.json();
    if (!res.ok || !body.success || !body.data?.user) throw new Error(responseError(body, 'Sign in failed'));
    setSession(body.data.user as AuthenticatedUser);
  };

  const setSession = (nextUser: AuthenticatedUser) => {
    sessionGeneration.current++;
    rememberOfflineSession(nextUser);
    setUser(nextUser);
    setIsOfflineSession(false);
    setReady(true);
    setPinUnlockedUntil(0);
  };

  const signup = async (input: SignUpInput): Promise<SignupResult> => {
    const res = await fetch('/api/v1/auth/signup', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = await res.json();
    if (res.status === 201 && body.success && body.data?.status === 'ACTIVE' && body.data.user) {
      sessionStorage.removeItem('sharvin_pending_verification_email');
      setSession(body.data.user as AuthenticatedUser);
      return { status: 'ACTIVE' };
    }
    if (res.status === 202 && body.success && body.data?.status === 'PENDING_VERIFICATION' && typeof body.data.email === 'string') {
      sessionStorage.setItem('sharvin_pending_verification_email', body.data.email);
      return { status: 'PENDING_VERIFICATION', email: body.data.email };
    }
    throw new Error(responseError(body, 'Sign-up failed'));
  };

  const verifyEmail = async (email: string, otp: string) => {
    const res = await fetch('/api/v1/auth/verify-email', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp }),
    });
    const body = await res.json();
    if (!res.ok || !body.success || !body.data?.user) {
      throw new Error(responseError(body, 'Email verification failed'));
    }
    sessionStorage.removeItem('sharvin_pending_verification_email');
    setSession(body.data.user as AuthenticatedUser);
  };

  const resendVerificationOtp = async (email: string) => {
    const res = await fetch('/api/v1/auth/resend-otp', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const body = await res.json();
    if (!res.ok || !body.success) throw new Error(responseError(body, 'Unable to resend verification code'));
  };

  const logout = async () => {
    const response = await fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'include' });
    if (!response.ok) throw new Error('Could not sign out. Please try again.');
    sessionGeneration.current++;
    setUser(null);
    setIsOfflineSession(false);
    if (user) await clearTenantOfflineData(user.id).catch(() => {});
    rememberOfflineSession(null);
    chatSocketService.disconnect();
    sessionStorage.removeItem('sharvin_token');
    localStorage.removeItem('sharvin_token');
    sessionStorage.removeItem('sharvin_pending_verification_email');
    setPinUnlockedUntil(0);
    setPinModalOpen(false);
  };

  const role = user?.userType ?? 'retailer';
  const permissions = user?.permissions ?? [];
  const hasPermission = (permission: string) => permissions.includes('*') || permissions.includes(permission);
  const profile = useMemo<BusinessProfile>(() => ({
    userId: user?.id ?? '',
    role,
    businessName: user?.businessName || 'Business account',
    ownerName: user?.fullName || '',
    phoneNumber: user?.phoneNumber || '',
    email: user?.email || '',
    gstNumber: user?.profile?.gstNumber || '',
    category: user?.profile?.businessCategory || '',
    address: '',
  }), [user, role]);

  const retailerSubRole: RetailerSubRole = user?.principalKind === 'owner'
    ? 'owner'
    : user?.roleName === 'retailer_manager' ? 'retailer_manager' : 'cashier';
  const wholesalerSubRole: WholesalerSubRole = user?.principalKind === 'owner'
    ? 'owner'
    : user?.roleName === 'wholesaler_manager' ? 'wholesaler_manager'
      : user?.roleName === 'godown_manager' ? 'godown_manager' : 'field_agent';
  const requiresCounterSecurity = !!user && (user.principalKind !== 'owner' || user.hasStaffAccounts === true);
  const isPinUnlocked = retailerSubRole !== 'cashier' || pinUnlockedUntil > Date.now();

  const promptOwnerPin = (actionName?: string) => {
    if (!requiresCounterSecurity) return;
    setPendingProtectedAction(actionName || 'perform this action');
    setPinModalOpen(true);
  };
  const verifyPin = async (pin: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/v1/auth/verify-owner-pin', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const body = await res.json();
      if (!res.ok || !body.success || !body.data?.verified) return false;
      setPinUnlockedUntil(body.data.unlockedUntil);
      setPinModalOpen(false);
      setPendingProtectedAction(null);
      return true;
    } catch {
      return false;
    }
  };

  const value: RoleContextType = {
    ready,
    isOfflineSession,
    user,
    isAuthenticated: Boolean(user),
    role,
    profile,
    permissions,
    hasPermission,
    login,
    setSession,
    signup,
    verifyEmail,
    resendVerificationOtp,
    logout,
    // Identity is established by login and cannot be changed by UI controls.
    setRole: () => undefined,
    toggleRole: () => undefined,
    retailerSubRole,
    setRetailerSubRole: () => undefined,
    wholesalerSubRole,
    setWholesalerSubRole: () => undefined,
    isPinUnlocked,
    requiresCounterSecurity,
    pinModalOpen,
    setPinModalOpen,
    pendingProtectedAction,
    promptOwnerPin,
    verifyPin,
    lockPin: () => setPinUnlockedUntil(0),
  };

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
};

export const useRole = () => {
  const context = useContext(RoleContext);
  if (!context) throw new Error('useRole must be used within a RoleProvider');
  return context;
};

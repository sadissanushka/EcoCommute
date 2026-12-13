export type AuthStackParamList = {
  Login: undefined;
  Register: undefined;
};

export type MainTabParamList = {
  Rides: undefined;
  Shuttles: undefined;
  Wallet: undefined;
  Safety: undefined;
  Profile: undefined;
};

/** Stack above the tabs, so any tab can open full-screen flows such as email verification. */
export type MainStackParamList = {
  Tabs: undefined;
  VerifyEmail: { reason?: 'booking' | 'signup' } | undefined;
};

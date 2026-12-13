import React, { useEffect } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { createStackNavigator } from '@react-navigation/stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Text } from 'react-native';

import { useAuthStore } from '../store/authStore';
import { Colors } from '../theme';
import { Loader } from '../components/Loader';
import { AuthStackParamList, MainStackParamList, MainTabParamList } from './types';

import { LoginScreen } from '../screens/LoginScreen';
import { RegisterScreen } from '../screens/RegisterScreen';
import { RidesScreen } from '../screens/RidesScreen';
import { ShuttlesScreen } from '../screens/ShuttlesScreen';
import { WalletScreen } from '../screens/WalletScreen';
import { SafetyScreen } from '../screens/SafetyScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { VerifyEmailScreen } from '../screens/VerifyEmailScreen';

const AuthStack = createStackNavigator<AuthStackParamList>();
const Tab = createBottomTabNavigator<MainTabParamList>();
const MainStack = createStackNavigator<MainStackParamList>();

const AuthNavigator = () => {
  return (
    <AuthStack.Navigator
      screenOptions={{
        headerShown: false,
        cardStyle: { backgroundColor: Colors.bgDark },
      }}
    >
      <AuthStack.Screen name="Login" component={LoginScreen} />
      <AuthStack.Screen name="Register" component={RegisterScreen} />
    </AuthStack.Navigator>
  );
};

const MainTabs = () => {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarStyle: {
          backgroundColor: Colors.bgCard,
          borderTopColor: Colors.border,
          height: 60,
          paddingBottom: 8,
          paddingTop: 6,
        },
        tabBarActiveTintColor: Colors.primary,
        tabBarInactiveTintColor: Colors.textMuted,
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
        },
        tabBarIcon: ({ focused }) => {
          let icon = '🚗';
          if (route.name === 'Rides') icon = '🚗';
          else if (route.name === 'Shuttles') icon = '🚌';
          else if (route.name === 'Wallet') icon = '💳';
          else if (route.name === 'Safety') icon = '🛡️';
          else if (route.name === 'Profile') icon = '👤';
          return <Text style={{ fontSize: focused ? 18 : 16 }}>{icon}</Text>;
        },
      })}
    >
      <Tab.Screen name="Rides" component={RidesScreen} />
      <Tab.Screen name="Shuttles" component={ShuttlesScreen} />
      <Tab.Screen name="Wallet" component={WalletScreen} />
      <Tab.Screen name="Safety" component={SafetyScreen} />
      <Tab.Screen name="Profile" component={ProfileScreen} />
    </Tab.Navigator>
  );
};

const MainNavigator = () => {
  // Read once: a fresh sign-up starts on email verification; everyone else starts on the tabs.
  const [startOnVerify] = React.useState(() => useAuthStore.getState().verifyAfterSignUp);
  return (
    <MainStack.Navigator
      initialRouteName={startOnVerify ? 'VerifyEmail' : 'Tabs'}
      screenOptions={{
        headerShown: false,
        cardStyle: { backgroundColor: Colors.bgDark },
      }}
    >
      <MainStack.Screen name="Tabs" component={MainTabs} />
      <MainStack.Screen
        name="VerifyEmail"
        component={VerifyEmailScreen}
        initialParams={startOnVerify ? { reason: 'signup' } : undefined}
        options={{
          headerShown: true,
          title: 'Email verification',
          headerStyle: { backgroundColor: Colors.bgCard },
          headerTintColor: Colors.textPrimary,
        }}
      />
    </MainStack.Navigator>
  );
};

export const AppNavigator = () => {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isRestoringSession = useAuthStore((state) => state.isRestoringSession);
  const initializeAuth = useAuthStore((state) => state.initializeAuth);

  useEffect(() => {
    initializeAuth();
  }, [initializeAuth]);

  if (isRestoringSession) {
    return <Loader message="Restoring session..." />;
  }

  return (
    <NavigationContainer>
      {isAuthenticated ? <MainNavigator /> : <AuthNavigator />}
    </NavigationContainer>
  );
};

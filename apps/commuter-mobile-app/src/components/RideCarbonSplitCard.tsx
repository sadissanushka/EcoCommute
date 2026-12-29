import React, { useEffect, useState } from 'react';
import { walletApi } from '../api/client';

export type PowertrainType = 'PETROL_92' | 'HYBRID' | 'ELECTRIC' | 'AUTO_DIESEL';

interface RideCarbonSplitCardProps {
  distanceKm: number | null;
  seats: number;
  fuelType: PowertrainType;
  onChangeFuelType: (fuel: PowertrainType) => void;
}

export const RideCarbonSplitCard: React.FC<RideCarbonSplitCardProps> = ({
  distanceKm,
  seats,
  fuelType,
  onChangeFuelType,
}) => {
  const [fuelPrices, setFuelPrices] = useState<Record<string, number>>({});
  const [result, setResult] = useState<{
    co2AvoidedKg: number;
    fuelCostLkr: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    walletApi
      .getFuelPrices()
      .then((prices) => {
        if (active) setFuelPrices(prices);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!distanceKm || distanceKm <= 0) {
      setResult(null);
      return;
    }

    let active = true;
    setLoading(true);
    const passengerCount = Math.max(1, seats);

    walletApi
      .calculateCarbon({
        distanceKm,
        fuelType,
        passengers: passengerCount,
        priceMinorPerLitre: fuelPrices[fuelType],
      })
      .then((res) => {
        if (!active) return;
        setResult({
          co2AvoidedKg: res.data.co2AvoidedKg,
          fuelCostLkr: res.data.fuelCostLkr,
        });
      })
      .catch(() => {
        if (active) setResult(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [distanceKm, seats, fuelType, fuelPrices]);

  if (!distanceKm || distanceKm <= 0) {
    return null;
  }

  const passengerCount = Math.max(1, seats);
  const perSeatLkr = result ? result.fuelCostLkr / passengerCount : 0;

  return (
    <div className="p-3 bg-surface-container-low rounded-xl border border-primary/20 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="material-symbols-outlined text-primary text-[16px]">eco</span>
          <span className="text-[11px] font-bold text-on-surface uppercase tracking-wider truncate">
            Ride CO₂ &amp; Fair-Split
          </span>
        </div>
        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 shrink-0">
          DEFRA 2024 · {distanceKm} km
        </span>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-on-surface-variant">Vehicle Powertrain</span>
        <select
          value={fuelType}
          onChange={(e) => onChangeFuelType(e.target.value as PowertrainType)}
          className="bg-surface-container-lowest text-xs font-semibold text-on-surface px-2.5 py-1.5 rounded-lg border border-outline-variant/40 outline-none cursor-pointer"
        >
          <option value="PETROL_92">Petrol (92 Octane)</option>
          <option value="HYBRID">Hybrid Petrol</option>
          <option value="ELECTRIC">Electric EV (Zero)</option>
          <option value="AUTO_DIESEL">Diesel</option>
        </select>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="bg-surface-container-lowest p-2 rounded-lg border border-primary/20 text-center">
          <span className="text-[10px] text-outline uppercase font-semibold block">
            CO₂ Avoided
          </span>
          <div className="text-sm font-bold text-primary">
            {loading && !result ? '...' : `${(result?.co2AvoidedKg ?? 0).toFixed(2)} kg`}
          </div>
        </div>

        <div className="bg-surface-container-lowest p-2 rounded-lg border border-secondary/20 text-center">
          <span className="text-[10px] text-outline uppercase font-semibold block">
            Fair Share / Seat
          </span>
          <div className="text-sm font-bold text-secondary">
            {loading && !result ? '...' : `LKR ${perSeatLkr.toFixed(2)}`}
          </div>
        </div>
      </div>
    </div>
  );
};

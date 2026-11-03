import { vehicles } from '../db/schema';
import { defineModel } from '../core/model';

/** Fahrzeuge – vorerst nur, was die Einsatzplanung braucht. Wartung, Karten, Übergaben folgen in Stufe 7. */
export const vehicleModel = defineModel({
  name: 'vehicle',
  label: 'Fahrzeug',
  labelPlural: 'Fahrzeuge',
  app: 'Fuhrpark',
  icon: 'truck',
  table: vehicles,
  displayField: 'name',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 100, list: true, search: true, help: 'z. B. „VW Crafter Montage 3“' },
    licensePlate: { label: 'Kennzeichen', type: 'char', maxLength: 20, list: true, search: true },
    type: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['car', 'PKW'],
        ['van', 'Transporter'],
        ['truck', 'LKW'],
        ['excavator', 'Bagger / Baumaschine'],
        ['trailer', 'Anhänger'],
      ],
    },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company' },
    formIds: { label: 'Übergabeprotokolle und Formulare', type: 'one2many', relation: 'form_entry', inverse: 'vehicleId' },
  },
  hooks: {
    beforeCreate(data) {
      if (typeof data.licensePlate === 'string') data.licensePlate = data.licensePlate.toUpperCase();
    },
    beforeWrite(data) {
      if (typeof data.licensePlate === 'string') data.licensePlate = data.licensePlate.toUpperCase();
    },
  },
});
